import {
  claimStripeWebhookEventDb,
  useInMemoryStore,
  lookupCheckoutSessionBindingDb,
  lookupOrgForSubscriptionDb,
  runTenantTransaction,
} from "./tenant-db.js";
import { logStructured, withSpan } from "./observability.js";

/**
 * Step 20 Billing & Subscription Module (`src/billing.ts`).
 *
 * Security & correctness invariants:
 * - Three plans stored in Neon (`free`, `pro`, `team`).
 * - Stripe runs strictly in TEST MODE (`sk_test_...`); live keys are refused.
 * - Checkout sessions are created ONLY on the server for a verified `owner` or `admin`
 *   of the signed-in company, and recorded in Neon `billing_checkout_sessions` against `orgId`.
 * - Webhooks verify `Stripe-Signature` via WebCrypto HMAC-SHA256 (`±300s` replay tolerance),
 *   claim `event.id` once (`stripe_webhook_events`), look up the company STRICTLY from our
 *   stored server record (NEVER trusting client/Stripe metadata), ignore out-of-order events
 *   older than `last_event_created`, and update `company_subscriptions` inside a forced-RLS
 *   tenant transaction.
 */

export type PlanId = "free" | "pro" | "team";
export type SubscriptionStatus = "active" | "past_due" | "canceled";

export interface BillingPlan {
  plan_id: PlanId;
  name: string;
  monthly_price_cents: number;
  monthly_call_limit: number;
  monthly_report_limit: number;
  monthly_import_limit: number;
  max_import_rows: number;
  description: string;
}

export interface CompanySubscription {
  org_id: string;
  plan_id: PlanId;
  status: SubscriptionStatus;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  last_event_created: number;
  updated_at: string;
  plan: BillingPlan;
}

export interface CheckoutSessionRecord {
  session_id: string;
  org_id: string;
  user_id: string;
  target_plan_id: PlanId;
  checkout_url: string;
  status: "open" | "completed" | "expired";
  created_at: string;
}

export const DEFAULT_PLANS: Record<PlanId, BillingPlan> = {
  free: {
    plan_id: "free",
    name: "Free",
    monthly_price_cents: 0,
    monthly_call_limit: 50,
    monthly_report_limit: 2,
    monthly_import_limit: 1,
    max_import_rows: 100,
    description:
      "Starter tier for evaluation: 50 monthly calls, 2 sales reports, 1 CSV import (up to 100 rows).",
  },
  pro: {
    plan_id: "pro",
    name: "Pro",
    monthly_price_cents: 2900,
    monthly_call_limit: 2000,
    monthly_report_limit: 25,
    monthly_import_limit: 20,
    max_import_rows: 500,
    description:
      "Growing distributor tier ($29/mo): 2,000 monthly calls, 25 sales reports, 20 CSV imports (up to 500 rows).",
  },
  team: {
    plan_id: "team",
    name: "Team",
    monthly_price_cents: 9900,
    monthly_call_limit: 15000,
    monthly_report_limit: 200,
    monthly_import_limit: 100,
    max_import_rows: 500,
    description:
      "Multi-rep commercial tier ($99/mo): 15,000 monthly calls, 200 sales reports, 100 CSV imports (up to 500 rows).",
  },
};

export const BILLING_EXEMPT_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);
export const COSTLY_REPORT_UNITS = 10;
export const COSTLY_IMPORT_ROW_THRESHOLD = 50;

export function isChatGptNonMonetized(env: Record<string, any> | undefined): boolean {
  return String(env?.CHATGPT_NON_MONETIZED || "").toLowerCase() === "true";
}

function cleanSecret(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/^["']|["']$/g, "");
  return cleaned.length > 0 ? cleaned : undefined;
}

export function getStripeSecretKey(env: Record<string, any> | undefined): string | undefined {
  return cleanSecret(env?.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY);
}

export function getStripeWebhookSecret(env: Record<string, any> | undefined): string | undefined {
  return cleanSecret(env?.STRIPE_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET);
}

export function getStripePriceId(
  env: Record<string, any> | undefined,
  planId: "pro" | "team"
): string | undefined {
  if (planId === "team") {
    return cleanSecret(env?.STRIPE_PRICE_ID_TEAM || process.env.STRIPE_PRICE_ID_TEAM);
  }
  return cleanSecret(env?.STRIPE_PRICE_ID_PRO || process.env.STRIPE_PRICE_ID_PRO);
}

export function isStripeTestKey(key: string | undefined): boolean {
  return Boolean(key && (key.startsWith("sk_test_") || key.startsWith("rk_test_")));
}

export function hasStripeConfigured(env: Record<string, any> | undefined): boolean {
  const key = getStripeSecretKey(env);
  const wh = getStripeWebhookSecret(env);
  return Boolean(isStripeTestKey(key) && wh);
}

// ---------------------------------------------------------------------------
// In-Memory Test Billing Store (used ONLY when DATABASE_URL is absent in Vitest)
// ---------------------------------------------------------------------------
export class InMemoryBillingStore {
  readonly subscriptions = new Map<string, CompanySubscription>();
  readonly checkoutSessions = new Map<string, CheckoutSessionRecord>();
  readonly processedEventIds = new Set<string>();

  constructor() {
    this.seedDefaults();
  }

  seedDefaults(): void {
    const now = new Date().toISOString();
    this.subscriptions.set("org_acme", {
      org_id: "org_acme",
      plan_id: "free",
      status: "active",
      stripe_customer_id: null,
      stripe_subscription_id: null,
      last_event_created: 0,
      updated_at: now,
      plan: { ...DEFAULT_PLANS.free },
    });
    this.subscriptions.set("org_enterprise", {
      org_id: "org_enterprise",
      plan_id: "team",
      status: "active",
      stripe_customer_id: "cus_test_enterprise",
      stripe_subscription_id: "sub_test_enterprise",
      last_event_created: 0,
      updated_at: now,
      plan: { ...DEFAULT_PLANS.team },
    });
  }

  clear(): void {
    this.subscriptions.clear();
    this.checkoutSessions.clear();
    this.processedEventIds.clear();
    this.seedDefaults();
  }
}

export const testBillingStore = new InMemoryBillingStore();

export function resetTestBilling(): void {
  testBillingStore.clear();
}

// ---------------------------------------------------------------------------
// Plan Reads & Updates (Neon Forced RLS in prod, InMemoryBillingStore in tests)
// ---------------------------------------------------------------------------
export async function getCompanySubscription(
  env: Record<string, any> | undefined,
  orgId: string
): Promise<CompanySubscription> {
  if (useInMemoryStore(env)) {
    const existing = testBillingStore.subscriptions.get(orgId);
    if (existing) return structuredClone(existing);
    const created: CompanySubscription = {
      org_id: orgId,
      plan_id: "free",
      status: "active",
      stripe_customer_id: null,
      stripe_subscription_id: null,
      last_event_created: 0,
      updated_at: new Date().toISOString(),
      plan: { ...DEFAULT_PLANS.free },
    };
    testBillingStore.subscriptions.set(orgId, created);
    return structuredClone(created);
  }

  return runTenantTransaction(env, orgId, "billing.get_subscription", async (client) => {
    const res = await client.query(
      `SELECT cs.org_id, cs.plan_id, cs.status, cs.stripe_customer_id, cs.stripe_subscription_id,
              cs.last_event_created, cs.updated_at,
              bp.name, bp.monthly_price_cents, bp.monthly_call_limit,
              bp.monthly_report_limit, bp.monthly_import_limit, bp.max_import_rows, bp.description
       FROM company_subscriptions cs
       JOIN billing_plans bp ON bp.plan_id = cs.plan_id
       WHERE cs.org_id = $1
       LIMIT 1;`,
      [orgId]
    );

    if (res.rows.length === 0) {
      await client.query(
        `INSERT INTO company_subscriptions (org_id, plan_id, status, last_event_created)
         VALUES ($1, 'free', 'active', 0)
         ON CONFLICT (org_id) DO NOTHING;`,
        [orgId]
      );
      return {
        org_id: orgId,
        plan_id: "free",
        status: "active",
        stripe_customer_id: null,
        stripe_subscription_id: null,
        last_event_created: 0,
        updated_at: new Date().toISOString(),
        plan: { ...DEFAULT_PLANS.free },
      };
    }

    const r = res.rows[0];
    const planId = (r.plan_id in DEFAULT_PLANS ? r.plan_id : "free") as PlanId;
    return {
      org_id: String(r.org_id),
      plan_id: planId,
      status: (r.status || "active") as SubscriptionStatus,
      stripe_customer_id: r.stripe_customer_id ? String(r.stripe_customer_id) : null,
      stripe_subscription_id: r.stripe_subscription_id ? String(r.stripe_subscription_id) : null,
      last_event_created: Number(r.last_event_created || 0),
      updated_at: new Date(r.updated_at).toISOString(),
      plan: {
        plan_id: planId,
        name: String(r.name),
        monthly_price_cents: Number(r.monthly_price_cents),
        monthly_call_limit: Number(r.monthly_call_limit),
        monthly_report_limit: Number(r.monthly_report_limit),
        monthly_import_limit: Number(r.monthly_import_limit),
        max_import_rows: Number(r.max_import_rows),
        description: String(r.description),
      },
    };
  });
}

/**
 * Runtime billing check for queued background jobs (Queues bulk imports & Workflows reports).
 * If the company's paid subscription was canceled while work was queued/paused, stops the work.
 */
export async function verifyBillingForBackgroundWork(
  env: Record<string, any> | undefined,
  orgId: string,
  options: { kind: "import" | "report"; rowCount?: number }
): Promise<{ ok: true; subscription: CompanySubscription } | { ok: false; reason: string }> {
  const sub = await getCompanySubscription(env, orgId);
  if (sub.status === "canceled") {
    return {
      ok: false,
      reason: `Refused: company '${orgId}' subscription was canceled; background ${options.kind} stopped at runtime check.`,
    };
  }
  if (options.kind === "import" && typeof options.rowCount === "number") {
    if (options.rowCount > sub.plan.max_import_rows) {
      return {
        ok: false,
        reason: `Refused: import has ${options.rowCount} rows, exceeding company '${orgId}' current '${sub.plan.name}' plan cap (${sub.plan.max_import_rows} rows).`,
      };
    }
  }
  return { ok: true, subscription: sub };
}

// ---------------------------------------------------------------------------
// Server-Side Stripe Checkout Session Creation (Owner/Admin Only, Test Mode Only)
// ---------------------------------------------------------------------------
export async function createCompanyCheckoutSession(
  env: Record<string, any> | undefined,
  caller: { orgId: string; userId: string; role: string },
  targetPlanId: "pro" | "team",
  serverOrigin: string,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: true; session: CheckoutSessionRecord } | { ok: false; status: number; reason: string }> {
  const normalizedRole = caller.role.toLowerCase();
  if (normalizedRole !== "admin" && normalizedRole !== "owner") {
    return {
      ok: false,
      status: 403,
      reason: `Forbidden: only a company owner or admin can upgrade the billing plan (current role: '${caller.role}').`,
    };
  }

  // Re-check live membership & role in D1 whenever DB is bound
  if (env?.DB) {
    const member = await env.DB.prepare(
      "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
    )
      .bind(caller.userId, caller.orgId)
      .first();
    const liveRole = String(member?.role || "").toLowerCase();
    if (!member || (liveRole !== "admin" && liveRole !== "owner")) {
      return {
        ok: false,
        status: 403,
        reason: "Forbidden: live D1 membership check confirmed caller is not an owner or admin.",
      };
    }
  }

  const stripeKey = getStripeSecretKey(env);
  if (stripeKey && !isStripeTestKey(stripeKey)) {
    return {
      ok: false,
      status: 400,
      reason: "Stripe must run in test mode (sk_test_* or rk_test_*) in this environment.",
    };
  }

  const plan = DEFAULT_PLANS[targetPlanId];
  const successUrl = `${serverOrigin}/billing/success?session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = `${serverOrigin}/billing/cancel`;

  let sessionId: string;
  let checkoutUrl: string;

  if (stripeKey) {
    const form = new URLSearchParams();
    form.set("mode", "subscription");
    form.set("success_url", successUrl);
    form.set("cancel_url", cancelUrl);
    form.set("client_reference_id", caller.orgId);

    const priceId = getStripePriceId(env, targetPlanId);
    if (priceId) {
      form.set("line_items[0][price]", priceId);
      form.set("line_items[0][quantity]", "1");
    } else {
      form.set("line_items[0][price_data][currency]", "usd");
      form.set("line_items[0][price_data][unit_amount]", String(plan.monthly_price_cents));
      form.set("line_items[0][price_data][recurring][interval]", "month");
      form.set("line_items[0][price_data][product_data][name]", `Stockroom ${plan.name} Plan`);
      form.set("line_items[0][quantity]", "1");
    }

    const res = await withSpan(
      "stripe.checkout.create",
      { env, orgId: caller.orgId, userId: caller.userId, attributes: { target_plan: targetPlanId } },
      async () =>
        fetchFn("https://api.stripe.com/v1/checkout/sessions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${stripeKey}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        })
    );

    if (!res.ok) {
      let stripeErrType = "api_error";
      let stripeErrCode = "";
      try {
        const parsed = (await res.json()) as { error?: { type?: string; code?: string } };
        if (parsed?.error?.type) stripeErrType = String(parsed.error.type);
        if (parsed?.error?.code) stripeErrCode = String(parsed.error.code);
      } catch {
        // ignore unparseable upstream body; never echo raw upstream Stripe JSON or key fragments
      }
      const hint =
        res.status === 401
          ? "Check that STRIPE_SECRET_KEY in Worker secrets is an active Stripe test key (sk_test_* or rk_test_* with Checkout Sessions write permission)."
          : "Check Stripe test-mode Dashboard logs for details.";
      return {
        ok: false,
        status: 502,
        reason: `Stripe Checkout creation failed (HTTP ${res.status}, type=${stripeErrType}${stripeErrCode ? `, code=${stripeErrCode}` : ""}). ${hint}`,
      };
    }

    const data = (await res.json()) as { id?: string; url?: string };
    if (!data.id || !data.url) {
      return { ok: false, status: 502, reason: "Stripe Checkout returned incomplete session data." };
    }
    sessionId = data.id;
    checkoutUrl = data.url;
  } else {
    // Deterministic test-mode mock Checkout session when STRIPE_SECRET_KEY is absent in Vitest
    sessionId = `cs_test_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
  }

  const record: CheckoutSessionRecord = {
    session_id: sessionId,
    org_id: caller.orgId,
    user_id: caller.userId,
    target_plan_id: targetPlanId,
    checkout_url: checkoutUrl,
    status: "open",
    created_at: new Date().toISOString(),
  };

  if (useInMemoryStore(env)) {
    testBillingStore.checkoutSessions.set(sessionId, record);
  } else {
    await runTenantTransaction(env, caller.orgId, "billing.record_checkout_session", async (client) => {
      await client.query(
        `INSERT INTO billing_checkout_sessions (session_id, org_id, user_id, target_plan_id, checkout_url, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'open', NOW())
         ON CONFLICT (session_id) DO NOTHING;`,
        [record.session_id, record.org_id, record.user_id, record.target_plan_id, record.checkout_url]
      );
    });
  }

  return { ok: true, session: record };
}

// ---------------------------------------------------------------------------
// Stripe Webhook Signature Verification (WebCrypto HMAC-SHA256, zero deps)
// ---------------------------------------------------------------------------
const textEncoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function signStripeWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSec = Math.floor(Date.now() / 1000)
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(`${timestampSec}.${rawBody}`));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${timestampSec},v1=${hex}`;
}

export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
  toleranceSec = 300
): Promise<{ ok: true; timestamp: number } | { ok: false; reason: string }> {
  if (!webhookSecret) {
    return { ok: false, reason: "STRIPE_WEBHOOK_SECRET is not configured on the server." };
  }
  if (!signatureHeader) {
    return { ok: false, reason: "Missing Stripe-Signature header." };
  }

  const parts = signatureHeader.split(",").map((p) => p.trim());
  let timestamp: number | null = null;
  const v1Sigs: string[] = [];

  for (const part of parts) {
    const [k, v] = part.split("=");
    if (k === "t" && v && /^\d+$/.test(v)) {
      timestamp = Number(v);
    } else if (k === "v1" && v) {
      v1Sigs.push(v);
    }
  }

  if (timestamp === null || v1Sigs.length === 0) {
    return { ok: false, reason: "Malformed Stripe-Signature header." };
  }
  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    return { ok: false, reason: "Stripe-Signature timestamp outside tolerance window." };
  }

  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const signedPayload = textEncoder.encode(`${timestamp}.${rawBody}`);

  for (const hex of v1Sigs) {
    const sigBytes = hexToBytes(hex);
    if (!sigBytes) continue;
    const valid = await crypto.subtle.verify("HMAC", key, sigBytes, signedPayload);
    if (valid) {
      return { ok: true, timestamp };
    }
  }

  return { ok: false, reason: "Invalid Stripe-Signature HMAC digest." };
}

// ---------------------------------------------------------------------------
// Stripe Webhook Event Processor (Idempotent, Server-Bound Org, Monotonic Time)
// ---------------------------------------------------------------------------
export interface StripeWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handleStripeWebhookRequest(
  request: Request,
  env: Record<string, any> | undefined
): Promise<StripeWebhookResult> {
  const rawBody = await request.text();
  const sigHeader = request.headers.get("stripe-signature");
  const webhookSecret = getStripeWebhookSecret(env);

  const verified = await verifyStripeWebhookSignature(rawBody, sigHeader, webhookSecret);
  if (!verified.ok) {
    logStructured(
      {
        level: "warn",
        event: "stripe.webhook.invalid_signature",
        outcome: "denied",
        error_type: "invalid_webhook_signature",
        detail: verified.reason,
      },
      env
    );
    return { status: 400, body: { error: "Invalid signature", message: verified.reason } };
  }

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "Malformed JSON payload" } };
  }

  const eventId = typeof event?.id === "string" ? event.id : "";
  const eventType = typeof event?.type === "string" ? event.type : "";
  const eventCreated = typeof event?.created === "number" ? Math.floor(event.created) : 0;
  const obj = event?.data?.object;

  if (!eventId || !eventType || !obj) {
    return { status: 400, body: { error: "Missing required Stripe event fields (id, type, data.object)" } };
  }

  const useNeon = !useInMemoryStore(env);

  // 1. Resolve verified org_id STRICTLY from our own server-recorded Neon/store records — NEVER from Stripe metadata!
  let verifiedOrgId: string | null = null;
  let serverRecordedPlan: PlanId | null = null;

  if (eventType === "checkout.session.completed") {
    const sessionId = typeof obj.id === "string" ? obj.id : "";
    if (!sessionId) {
      return { status: 200, body: { received: true, ignored: true, reason: "Missing session id" } };
    }
    if (!useNeon) {
      const rec = testBillingStore.checkoutSessions.get(sessionId);
      if (rec) {
        verifiedOrgId = rec.org_id;
        serverRecordedPlan = rec.target_plan_id;
      }
    } else {
      const binding = await lookupCheckoutSessionBindingDb(env, sessionId);
      if (binding) {
        verifiedOrgId = binding.org_id;
        serverRecordedPlan = binding.target_plan_id as PlanId;
      }
    }
  } else if (
    eventType === "customer.subscription.updated" ||
    eventType === "customer.subscription.deleted"
  ) {
    const subId = typeof obj.id === "string" ? obj.id : "";
    if (subId) {
      if (!useNeon) {
        for (const sub of testBillingStore.subscriptions.values()) {
          if (sub.stripe_subscription_id === subId) {
            verifiedOrgId = sub.org_id;
            break;
          }
        }
      } else {
        verifiedOrgId = await lookupOrgForSubscriptionDb(
          env,
          subId,
          typeof obj.customer === "string" ? obj.customer : null
        );
      }
    }
  } else {
    return { status: 200, body: { received: true, ignored: true, reason: `Unhandled event type '${eventType}'` } };
  }

  // 2. Exact-once event deduplication
  let claimed = false;
  if (!useNeon) {
    if (!testBillingStore.processedEventIds.has(eventId)) {
      testBillingStore.processedEventIds.add(eventId);
      claimed = true;
    }
  } else {
    claimed = await claimStripeWebhookEventDb(env, eventId, eventType, eventCreated, verifiedOrgId);
  }

  if (!claimed) {
    logStructured(
      {
        level: "info",
        event: "stripe.webhook.duplicate",
        org_id: verifiedOrgId ?? undefined,
        outcome: "ok",
        attributes: { event_id: eventId, event_type: eventType },
      },
      env
    );
    return { status: 200, body: { received: true, duplicate: true, event_id: eventId } };
  }

  if (!verifiedOrgId) {
    logStructured(
      {
        level: "warn",
        event: "stripe.webhook.unknown_binding",
        outcome: "denied",
        error_type: "unmatched_billing_record",
        attributes: { event_id: eventId, event_type: eventType },
      },
      env
    );
    return {
      status: 200,
      body: { received: true, ignored: true, reason: "No server-recorded company binding found for this Stripe object." },
    };
  }

  // 3. Determine target plan & status
  let nextPlanId: PlanId = serverRecordedPlan ?? "free";
  let nextStatus: SubscriptionStatus = "active";
  let stripeCustomerId: string | null = typeof obj.customer === "string" ? obj.customer : null;
  let stripeSubscriptionId: string | null =
    eventType === "checkout.session.completed"
      ? typeof obj.subscription === "string"
        ? obj.subscription
        : null
      : typeof obj.id === "string"
        ? obj.id
        : null;

  if (eventType === "customer.subscription.deleted") {
    nextPlanId = "free";
    nextStatus = "canceled";
  } else if (eventType === "customer.subscription.updated") {
    const stripeStatus = String(obj.status || "active");
    if (stripeStatus === "canceled" || stripeStatus === "unpaid" || stripeStatus === "incomplete_expired") {
      nextPlanId = "free";
      nextStatus = "canceled";
    } else if (stripeStatus === "past_due") {
      const current = await getCompanySubscription(env, verifiedOrgId);
      nextPlanId = current.plan_id;
      nextStatus = "past_due";
    } else {
      const priceId = obj?.items?.data?.[0]?.price?.id;
      const teamPrice = getStripePriceId(env, "team");
      const proPrice = getStripePriceId(env, "pro");
      if (priceId && teamPrice && priceId === teamPrice) {
        nextPlanId = "team";
      } else if (priceId && proPrice && priceId === proPrice) {
        nextPlanId = "pro";
      } else {
        const current = await getCompanySubscription(env, verifiedOrgId);
        nextPlanId = current.plan_id;
      }
      nextStatus = "active";
    }
  }

  // 4. Apply update under forced RLS ONLY if event.created >= existing.last_event_created (out-of-order protection)
  let applied = false;
  if (!useNeon) {
    const existing = await getCompanySubscription(env, verifiedOrgId);
    if (eventCreated < existing.last_event_created) {
      return {
        status: 200,
        body: {
          received: true,
          ignored: true,
          reason: `Out-of-order event (${eventCreated} < ${existing.last_event_created}) ignored.`,
          org_id: verifiedOrgId,
        },
      };
    }
    const updated: CompanySubscription = {
      org_id: verifiedOrgId,
      plan_id: nextPlanId,
      status: nextStatus,
      stripe_customer_id: stripeCustomerId ?? existing.stripe_customer_id,
      stripe_subscription_id: stripeSubscriptionId ?? existing.stripe_subscription_id,
      last_event_created: eventCreated,
      updated_at: new Date().toISOString(),
      plan: { ...DEFAULT_PLANS[nextPlanId] },
    };
    testBillingStore.subscriptions.set(verifiedOrgId, updated);
    if (eventType === "checkout.session.completed" && typeof obj.id === "string") {
      const sess = testBillingStore.checkoutSessions.get(obj.id);
      if (sess) sess.status = "completed";
    }
    applied = true;
  } else {
    applied = await runTenantTransaction(env, verifiedOrgId, "billing.apply_webhook", async (client) => {
      const curRes = await client.query(
        "SELECT last_event_created, stripe_customer_id, stripe_subscription_id FROM company_subscriptions WHERE org_id = $1 FOR UPDATE;",
        [verifiedOrgId]
      );
      const prevCreated = curRes.rows.length > 0 ? Number(curRes.rows[0].last_event_created || 0) : 0;
      if (eventCreated < prevCreated) {
        return false;
      }

      await client.query(
        `INSERT INTO company_subscriptions (
           org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_created, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (org_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           status = EXCLUDED.status,
           stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, company_subscriptions.stripe_customer_id),
           stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, company_subscriptions.stripe_subscription_id),
           last_event_created = EXCLUDED.last_event_created,
           updated_at = NOW();`,
        [
          verifiedOrgId,
          nextPlanId,
          nextStatus,
          stripeCustomerId,
          stripeSubscriptionId,
          eventCreated,
        ]
      );

      if (eventType === "checkout.session.completed" && typeof obj.id === "string") {
        await client.query(
          "UPDATE billing_checkout_sessions SET status = 'completed' WHERE session_id = $1 AND org_id = $2;",
          [obj.id, verifiedOrgId]
        );
      }
      return true;
    });
  }

  logStructured(
    {
      level: "info",
      event: applied ? "stripe.webhook.applied" : "stripe.webhook.stale_ignored",
      org_id: verifiedOrgId,
      outcome: "ok",
      attributes: {
        event_id: eventId,
        event_type: eventType,
        plan_id: nextPlanId,
        status: nextStatus,
        applied,
      },
    },
    env
  );

  return {
    status: 200,
    body: {
      received: true,
      applied,
      ignored: !applied,
      org_id: verifiedOrgId,
      plan_id: nextPlanId,
      status: nextStatus,
    },
  };
}
