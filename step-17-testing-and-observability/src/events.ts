import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { hasTenantDatabase, runTenantTransaction } from "./tenant-db.js";
import { logStructured, withSpan } from "./observability.js";
import { z } from "zod/v4";
import type {
  MessageBatchLike,
  QueueProducerLike,
  TenantEnvelope,
} from "./imports.js";
import {
  callDeliverCompanyEvent,
  callGetCompanyEventsState,
  callGetRecentCompanyEvents,
  callRemoveEventSubscription,
  callUpsertEventSubscription,
  getCompanyEventsStub,
  type DomainEventType,
  type EventDeliveryMode,
  type EventSubscription,
  type StoredDomainEvent,
  type UserStateNamespaceLike,
} from "./user-state.js";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const EVENTS_QUEUE_NAME = "learn-mcp-step-17-events";
export const EVENTS_DLQ_NAME = "learn-mcp-step-17-events-dlq";
export const DEFAULT_MONTHLY_THRESHOLD_USD = 5000;

/**
 * Domain Event 1: `order.created`
 *
 * Emitted transactionally inside `createOrderForTenant` whenever a new sales order
 * commits to Neon Postgres. Payload is deliberately small, actionable, and free of
 * personal data (no customer emails, addresses, phone numbers, or raw notes).
 */
export interface OrderCreatedPayload {
  order_id: string;
  total_amount: number;
  item_count: number;
  customer_name: string;
  order_date: string;
  currency: "USD";
  suggested_action: string;
}

/**
 * Domain Event 2: `sales.threshold_reached`
 *
 * Emitted transactionally when a company's monthly sales total crosses its configured
 * revenue threshold (from the company's event hub config or company playbook).
 * Deterministic event ID ensures crossing a threshold emits once per (org, month, threshold).
 */
export interface SalesThresholdReachedPayload {
  month: string; // YYYY-MM
  monthly_total: number;
  threshold: number;
  previous_total: number;
  currency: "USD";
  suggested_action: string;
}

export interface DomainEventQueueMessage {
  event_id: string;
  event_type: DomainEventType;
  tenant: TenantEnvelope;
  occurred_at: string;
  payload: Record<string, unknown>;
}

export interface OutboxRecord {
  event_id: string;
  org_id: string;
  user_id: string;
  request_id: string;
  event_type: DomainEventType;
  payload_json: Record<string, unknown>;
  status: "pending" | "published" | "delivered" | "failed";
  delivery_attempts: number;
  published_at: string | null;
  delivered_at: string | null;
  last_error: string | null;
  created_at: string;
}

export function deterministicOrderCreatedEventId(orderId: string): string {
  return `evt_ord_${orderId}`;
}

export function deterministicThresholdEventId(
  orgId: string,
  month: string,
  thresholdUsd: number
): string {
  const safeOrg = orgId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const thresholdCents = Math.round(thresholdUsd * 100);
  return `evt_thr_${safeOrg}_${month}_${thresholdCents}`;
}

function sanitizeEventLabel(raw: string, maxLen = 80): string {
  return raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function buildOrderCreatedEvent(
  tenant: TenantEnvelope,
  input: {
    order_id: string;
    total_amount: number;
    item_count: number;
    customer_name: string;
    order_date: string;
  }
): DomainEventQueueMessage {
  const payload: OrderCreatedPayload = {
    order_id: input.order_id,
    total_amount: Number(input.total_amount.toFixed(2)),
    item_count: input.item_count,
    customer_name: sanitizeEventLabel(input.customer_name) || "Customer",
    order_date: input.order_date,
    currency: "USD",
    suggested_action:
      "Use react_to_sales_event or get_sales_summary to view the SalesChart widget, or list_orders to inspect recent orders.",
  };
  return {
    event_id: deterministicOrderCreatedEventId(input.order_id),
    event_type: "order.created",
    tenant,
    occurred_at: input.order_date,
    payload: payload as unknown as Record<string, unknown>,
  };
}

export function buildSalesThresholdReachedEvent(
  tenant: TenantEnvelope,
  input: {
    month: string;
    monthly_total: number;
    threshold: number;
    previous_total: number;
    occurred_at: string;
  }
): DomainEventQueueMessage {
  const payload: SalesThresholdReachedPayload = {
    month: input.month,
    monthly_total: Number(input.monthly_total.toFixed(2)),
    threshold: Number(input.threshold.toFixed(2)),
    previous_total: Number(input.previous_total.toFixed(2)),
    currency: "USD",
    suggested_action:
      "Monthly sales target crossed! Call react_to_sales_event (or generate_sales_report) to start a durable report task and open the TaskStatus widget.",
  };
  return {
    event_id: deterministicThresholdEventId(tenant.orgId, input.month, input.threshold),
    event_type: "sales.threshold_reached",
    tenant,
    occurred_at: input.occurred_at,
    payload: payload as unknown as Record<string, unknown>,
  };
}

// ---------------------------------------------------------------------------
// Strict SSRF Protection for Webhook URLs (HTTPS-only, public host only, no redirects)
// ---------------------------------------------------------------------------
function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => {
    if (!/^\d+$/.test(p)) return -1;
    // Block octal leading-zero forms like 0177.0.0.1
    if (p.length > 1 && p.startsWith("0")) return -2;
    const n = Number(p);
    return n >= 0 && n <= 255 ? n : -1;
  });
  if (nums.some((n) => n === -2)) return true; // Reject octal-ambiguous IPv4
  if (nums.some((n) => n < 0)) return false;

  const [a, b, c] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function isPrivateOrReservedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(":")) return false;
  if (host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "0:0:0:0:0:0:0:0") {
    return true;
  }
  // IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (host.startsWith("::ffff:") || host.startsWith("0:0:0:0:0:ffff:")) {
    return true;
  }
  const firstHextet = host.split(":")[0] || "";
  if (firstHextet.startsWith("fc") || firstHextet.startsWith("fd")) return true; // fc00::/7 ULA
  if (
    firstHextet.startsWith("fe8") ||
    firstHextet.startsWith("fe9") ||
    firstHextet.startsWith("fea") ||
    firstHextet.startsWith("feb")
  ) {
    return true; // fe80::/10 link-local
  }
  if (firstHextet.startsWith("ff")) return true; // ff00::/8 multicast
  return false;
}

export function validateWebhookUrl(
  rawUrl: string
): { ok: true; url: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "Invalid webhook URL syntax." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Webhook URL must use https:// (plain HTTP and other schemes are blocked)." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Webhook URL must not embed credentials." };
  }

  // Normalize trailing DNS root dot(s) so 'localhost.' or 'metadata.google.internal.' cannot bypass checks
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) {
    return { ok: false, reason: "Webhook URL is missing a hostname." };
  }

  // Block localhost, local/internal TLDs, and cloud metadata hostnames
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".localdomain") ||
    host === "metadata" ||
    host === "metadata.google.internal"
  ) {
    return { ok: false, reason: `Webhook host '${host}' is a local or internal address and is blocked.` };
  }

  // Block IPv6 loopback, ULA, link-local, mapped IPv4
  if (host.includes(":") || host.startsWith("[")) {
    if (isPrivateOrReservedIpv6(host)) {
      return { ok: false, reason: `Webhook IPv6 address '${host}' is private or local and is blocked.` };
    }
    return { ok: false, reason: "Raw IPv6 literals are not allowed for webhook URLs; use a public HTTPS domain." };
  }

  // Block single-label hosts or numeric/hex obfuscated IPs (e.g., 2130706433, 0x7f000001)
  if (!host.includes(".") || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return { ok: false, reason: `Webhook host '${host}' must be a public domain name.` };
  }

  // Block private/reserved IPv4 literals (and octal-obfuscated IPv4)
  if (/^[\d.]+$/.test(host)) {
    if (isPrivateOrReservedIpv4(host)) {
      return { ok: false, reason: `Webhook IPv4 address '${host}' is private, loopback, or link-local and is blocked.` };
    }
  }

  return { ok: true, url: parsed.toString() };
}

export async function deliverEventToWebhook(
  webhookUrl: string,
  event: StoredDomainEvent,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const check = validateWebhookUrl(webhookUrl);
  if (!check.ok) {
    return { ok: false, error: check.reason };
  }

  try {
    const res = await fetchFn(check.url, {
      method: "POST",
      redirect: "manual", // Never follow HTTP redirects (prevents redirect-to-internal SSRF)
      headers: {
        "Content-Type": "application/json",
        "X-Stockroom-Event-Id": event.event_id,
        "X-Stockroom-Event-Type": event.event_type,
        "X-Stockroom-Org-Id": event.org_id,
      },
      body: JSON.stringify(event),
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(5000) : undefined,
    });

    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        status: res.status,
        error: `Webhook redirect (HTTP ${res.status}) rejected for SSRF protection.`,
      };
    }

    if (!res.ok) {
      return { ok: false, status: res.status, error: `Webhook returned HTTP ${res.status}` };
    }
    return { ok: true, status: res.status };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// In-Memory Outbox & Queue Test Harness (used ONLY when DATABASE_URL /
// DOMAIN_EVENTS_QUEUE are absent in local Node Vitest tests)
// ---------------------------------------------------------------------------
export class InMemoryEventOutboxStore {
  readonly outbox = new Map<string, OutboxRecord>(); // key: `${orgId}:${eventId}`
  readonly monthlyTotals = new Map<string, number>(); // key: `${orgId}:${YYYY-MM}`

  clear(): void {
    this.outbox.clear();
    this.monthlyTotals.clear();
  }
}

export class InMemoryEventsQueue implements QueueProducerLike<DomainEventQueueMessage> {
  readonly sent: DomainEventQueueMessage[] = [];

  async send(message: DomainEventQueueMessage): Promise<void> {
    this.sent.push(structuredClone(message));
  }

  async sendBatch(messages: Array<{ body: DomainEventQueueMessage }>): Promise<void> {
    for (const m of messages) {
      this.sent.push(structuredClone(m.body));
    }
  }

  clear(): void {
    this.sent.length = 0;
  }
}

export const testEventOutboxStore = new InMemoryEventOutboxStore();
export const testEventsQueue = new InMemoryEventsQueue();

async function runTenantTx<T>(
  env: Record<string, any> | undefined,
  orgId: string,
  operation: string,
  fn: (client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }) => Promise<T>
): Promise<T> {
  return runTenantTransaction(env, orgId, operation, fn);
}

// ---------------------------------------------------------------------------
// Transactional Outbox Operations
// ---------------------------------------------------------------------------
/**
 * Writes an event into Neon `event_outbox` INSIDE the caller's existing SQL transaction.
 * If the business transaction rolls back, this outbox insert rolls back with it.
 * Uses ON CONFLICT (event_id, org_id) DO NOTHING for idempotency.
 */
export async function insertOutboxEventInTx(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  event: DomainEventQueueMessage
): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO event_outbox (
       event_id, org_id, user_id, request_id, event_type, payload_json, status, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending', $7::timestamptz)
     ON CONFLICT (event_id, org_id) DO NOTHING
     RETURNING event_id;`,
    [
      event.event_id,
      event.tenant.orgId,
      event.tenant.userId,
      event.tenant.requestId,
      event.event_type,
      JSON.stringify(event.payload),
      event.occurred_at,
    ]
  );
  return res.rows.length > 0;
}

export function insertOutboxEventInMemory(event: DomainEventQueueMessage): boolean {
  const key = `${event.tenant.orgId}:${event.event_id}`;
  if (testEventOutboxStore.outbox.has(key)) return false;
  testEventOutboxStore.outbox.set(key, {
    event_id: event.event_id,
    org_id: event.tenant.orgId,
    user_id: event.tenant.userId,
    request_id: event.tenant.requestId,
    event_type: event.event_type,
    payload_json: structuredClone(event.payload),
    status: "pending",
    delivery_attempts: 0,
    published_at: null,
    delivered_at: null,
    last_error: null,
    created_at: event.occurred_at,
  });
  return true;
}

/**
 * Publishes already-committed outbox events onto Cloudflare Queues.
 * Called ONLY after the database transaction commits. If enqueue fails,
 * rows remain durable in `event_outbox` with status='pending' for retry/polling.
 */
export async function publishOutboxEventsToQueue(
  env: Record<string, any> | undefined,
  events: DomainEventQueueMessage[]
): Promise<{ published: number; queueError: string | null }> {
  if (events.length === 0) return { published: 0, queueError: null };

  const queue =
    (env?.DOMAIN_EVENTS_QUEUE as QueueProducerLike<DomainEventQueueMessage> | undefined) ??
    testEventsQueue;

  try {
    await withSpan(
      "queue.publish.domain_events",
      {
        env,
        orgId: events[0]?.tenant.orgId,
        userId: events[0]?.tenant.userId,
        requestId: events[0]?.tenant.requestId,
        attributes: {
          queue: EVENTS_QUEUE_NAME,
          event_count: events.length,
        },
      },
      async () => {
        await queue.sendBatch(events.map((body) => ({ body })));
      }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Do not throw and fail an already-committed order: outbox holds the durable event.
    return { published: 0, queueError: msg };
  }

  const nowIso = new Date().toISOString();
  if (!hasTenantDatabase(env)) {
    for (const evt of events) {
      const rec = testEventOutboxStore.outbox.get(`${evt.tenant.orgId}:${evt.event_id}`);
      if (rec && rec.status === "pending") {
        rec.status = "published";
        rec.published_at = nowIso;
      }
    }
    return { published: events.length, queueError: null };
  }

  try {
    const orgId = events[0].tenant.orgId;
    const ids = events.map((e) => e.event_id);
    await runTenantTx(env, orgId, "events.mark_published", async (client) => {
      await client.query(
        `UPDATE event_outbox
         SET status = CASE WHEN status = 'pending' THEN 'published' ELSE status END,
             published_at = COALESCE(published_at, NOW())
         WHERE org_id = $1 AND event_id = ANY($2::text[]);`,
        [orgId, ids]
      );
    });
  } catch {
    // Queue already accepted the messages; consumer will mark them 'delivered'.
  }

  return { published: events.length, queueError: null };
}

async function verifySubscriberMembership(
  env: Record<string, any> | undefined,
  orgId: string,
  userId: string
): Promise<boolean> {
  if (!env?.DB) {
    if (hasTenantDatabase(env)) return false;
    return true;
  }
  const member = await env.DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
  )
    .bind(userId, orgId)
    .first();
  return Boolean(member && member.organizationId === orgId);
}

/**
 * Queue consumer for `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq`.
 * Verifies tenant ownership in outbox, deduplicates atomically via `org:<orgId>:events` DO,
 * and delivers webhooks (re-checking subscriber D1 membership + SSRF rules + no redirects).
 */
export async function handleDomainEventsQueue(
  batch: MessageBatchLike<DomainEventQueueMessage>,
  env: Record<string, any> | undefined,
  options?: {
    fallbackUserStateNamespace?: UserStateNamespaceLike;
    fetchFn?: typeof fetch;
  }
): Promise<void> {
  const isDlq = batch.queue === EVENTS_DLQ_NAME || batch.queue.endsWith("-dlq");
  const useNeon = hasTenantDatabase(env);
  const doNs = (env?.USER_STATE as UserStateNamespaceLike | undefined) ?? options?.fallbackUserStateNamespace;

  await withSpan(
    isDlq ? "queue.consume.domain_events_dlq" : "queue.consume.domain_events",
    {
      env,
      attributes: {
        queue: batch.queue,
        batch_size: batch.messages.length,
        is_dlq: isDlq,
      },
    },
    async () => {
      for (const message of batch.messages) {
        const msg = message.body;
        if (!msg?.event_id || !msg?.tenant?.orgId || !msg?.event_type) {
          message.ack();
          continue;
        }

        const orgId = msg.tenant.orgId;
        try {
          if (isDlq) {
            if (!useNeon) {
              const rec = testEventOutboxStore.outbox.get(`${orgId}:${msg.event_id}`);
              if (rec) {
                rec.status = "failed";
                rec.last_error = "Moved to events dead-letter queue after exhausting retries";
              }
            } else {
              await runTenantTx(env, orgId, "events.dlq", async (client) => {
                await client.query(
                  `UPDATE event_outbox
                   SET status = 'failed',
                       last_error = 'Moved to events dead-letter queue after exhausting retries'
                   WHERE event_id = $1 AND org_id = $2;`,
                  [msg.event_id, orgId]
                );
              });
            }
            message.ack();
            continue;
          }

          // 1. Verify outbox ownership matches envelope.orgId (blocks cross-tenant queue tampering)
          if (!useNeon) {
            const rec = testEventOutboxStore.outbox.get(`${orgId}:${msg.event_id}`);
            if (!rec || rec.org_id !== orgId) {
              message.ack();
              continue;
            }
          } else {
            const exists = await runTenantTx(env, orgId, "events.verify_outbox", async (client) => {
              const r = await client.query(
                "SELECT event_id, org_id FROM event_outbox WHERE event_id = $1 AND org_id = $2;",
                [msg.event_id, orgId]
              );
              return r.rows.length > 0;
            });
            if (!exists) {
              message.ack();
              continue;
            }
          }

          const storedEvent: StoredDomainEvent = {
            event_id: msg.event_id,
            event_type: msg.event_type,
            org_id: orgId,
            user_id: msg.tenant.userId,
            request_id: msg.tenant.requestId,
            occurred_at: msg.occurred_at,
            payload: msg.payload,
          };

          // 2. Atomic deduplication & fan-out via company-scoped DO (`org:<orgId>:events`)
          let webhookSubs: EventSubscription[] = [];
          let isDuplicate = false;
          if (doNs) {
            const stub = getCompanyEventsStub(doNs, orgId);
            const delivery = await callDeliverCompanyEvent(stub, storedEvent);
            isDuplicate = delivery.duplicate;
            webhookSubs = delivery.webhook_subscriptions;
          }

          if (isDuplicate) {
            message.ack();
            continue;
          }

          // 3. Deliver to matching SSRF-validated HTTPS webhooks (only for active company members!)
          const webhookErrors: string[] = [];
          for (const sub of webhookSubs) {
            if (!sub.webhook_url) continue;
            const stillMember = await verifySubscriberMembership(env, orgId, sub.user_id);
            if (!stillMember) continue;

            const res = await deliverEventToWebhook(sub.webhook_url, storedEvent, options?.fetchFn ?? fetch);
            if (!res.ok) {
              webhookErrors.push(`${sub.subscription_id}: ${res.error || "delivery failed"}`);
            }
          }

          // 4. Mark outbox row delivered
          const nowIso = new Date().toISOString();
          if (!useNeon) {
            const rec = testEventOutboxStore.outbox.get(`${orgId}:${msg.event_id}`);
            if (rec) {
              rec.status = "delivered";
              rec.delivery_attempts += 1;
              rec.delivered_at = rec.delivered_at ?? nowIso;
              rec.last_error = webhookErrors.length > 0 ? webhookErrors.join("; ") : null;
            }
          } else {
            await runTenantTx(env, orgId, "events.mark_delivered", async (client) => {
              await client.query(
                `UPDATE event_outbox
                 SET status = 'delivered',
                     delivery_attempts = delivery_attempts + 1,
                     delivered_at = COALESCE(delivered_at, NOW()),
                     last_error = $3::text
                 WHERE event_id = $1 AND org_id = $2;`,
                [msg.event_id, orgId, webhookErrors.length > 0 ? webhookErrors.join("; ") : null]
              );
            });
          }

          logStructured(
            {
              level: "info",
              event: "domain_event.delivered",
              org_id: orgId,
              user_id: msg.tenant.userId,
              request_id: msg.tenant.requestId,
              outcome: "ok",
              attributes: {
                event_id: msg.event_id,
                event_type: msg.event_type,
                webhook_errors: webhookErrors.length,
              },
            },
            env
          );

          message.ack();
        } catch (err) {
          logStructured(
            {
              level: "error",
              event: "domain_event.retry",
              org_id: orgId,
              user_id: msg.tenant.userId,
              request_id: msg.tenant.requestId,
              outcome: "error",
              error_type: err instanceof Error ? err.name : "EventDeliveryError",
            },
            env
          );
          message.retry({ delaySeconds: 5 });
        }
      }
    }
  );
}

export async function listRecentEventsForOrg(
  env: Record<string, any> | undefined,
  doNs: UserStateNamespaceLike | undefined,
  orgId: string,
  options?: { eventType?: DomainEventType; limit?: number; sinceEventId?: string }
): Promise<StoredDomainEvent[]> {
  const limit = Math.min(50, Math.max(1, options?.limit ?? 20));
  let events: StoredDomainEvent[] = [];

  if (hasTenantDatabase(env)) {
    events = await runTenantTx(env, orgId, "events.list_recent", async (client) => {
      const res = await client.query(
        `SELECT event_id, org_id, user_id, request_id, event_type, payload_json, created_at
         FROM event_outbox
         WHERE org_id = $1
           AND ($2::text IS NULL OR event_type = $2::text)
         ORDER BY created_at DESC, event_id DESC
         LIMIT $3;`,
        [orgId, options?.eventType ?? null, limit]
      );
      return res.rows.map((r) => ({
        event_id: String(r.event_id),
        event_type: r.event_type as DomainEventType,
        org_id: String(r.org_id),
        user_id: String(r.user_id),
        request_id: String(r.request_id),
        occurred_at: new Date(r.created_at).toISOString(),
        payload: typeof r.payload_json === "string" ? JSON.parse(r.payload_json) : r.payload_json,
      }));
    });
  } else {
    // Prefer company DO delivered inbox if populated, merged with in-memory outbox for orgId
    const byId = new Map<string, StoredDomainEvent>();
    if (doNs) {
      const stub = getCompanyEventsStub(doNs, orgId);
      const fromDo = await callGetRecentCompanyEvents(stub, {
        eventType: options?.eventType,
        limit,
      });
      for (const e of fromDo.events) byId.set(e.event_id, e);
    }
    for (const rec of testEventOutboxStore.outbox.values()) {
      if (rec.org_id !== orgId) continue;
      if (options?.eventType && rec.event_type !== options.eventType) continue;
      if (!byId.has(rec.event_id)) {
        byId.set(rec.event_id, {
          event_id: rec.event_id,
          event_type: rec.event_type,
          org_id: rec.org_id,
          user_id: rec.user_id,
          request_id: rec.request_id,
          occurred_at: rec.created_at,
          payload: structuredClone(rec.payload_json),
        });
      }
    }
    events = [...byId.values()]
      .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at) || b.event_id.localeCompare(a.event_id))
      .slice(0, limit);
  }

  if (options?.sinceEventId) {
    const idx = events.findIndex((e) => e.event_id === options.sinceEventId);
    if (idx >= 0) {
      events = events.slice(0, idx);
    }
  }

  return events;
}

export async function getEventByIdForOrg(
  env: Record<string, any> | undefined,
  doNs: UserStateNamespaceLike | undefined,
  orgId: string,
  eventId: string
): Promise<StoredDomainEvent | null> {
  if (hasTenantDatabase(env)) {
    return runTenantTx(env, orgId, "events.get_by_id", async (client) => {
      const res = await client.query(
        `SELECT event_id, org_id, user_id, request_id, event_type, payload_json, created_at
         FROM event_outbox
         WHERE event_id = $1 AND org_id = $2;`,
        [eventId, orgId]
      );
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      return {
        event_id: String(r.event_id),
        event_type: r.event_type as DomainEventType,
        org_id: String(r.org_id),
        user_id: String(r.user_id),
        request_id: String(r.request_id),
        occurred_at: new Date(r.created_at).toISOString(),
        payload: typeof r.payload_json === "string" ? JSON.parse(r.payload_json) : r.payload_json,
      };
    });
  }

  const rec = testEventOutboxStore.outbox.get(`${orgId}:${eventId}`);
  if (rec) {
    return {
      event_id: rec.event_id,
      event_type: rec.event_type,
      org_id: rec.org_id,
      user_id: rec.user_id,
      request_id: rec.request_id,
      occurred_at: rec.created_at,
      payload: structuredClone(rec.payload_json),
    };
  }
  if (doNs) {
    const stub = getCompanyEventsStub(doNs, orgId);
    const { events } = await callGetRecentCompanyEvents(stub, { limit: 100 });
    return events.find((e) => e.event_id === eventId) ?? null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// MCP Events Protocol Extension (`io.modelcontextprotocol/events`)
// ---------------------------------------------------------------------------
const EventsSubscribeParamsSchema = z.object({
  eventTypes: z
    .array(z.enum(["order.created", "sales.threshold_reached"]))
    .min(1)
    .max(2),
  deliveryMode: z.enum(["poll", "push", "webhook"]).optional().default("poll"),
  webhookUrl: z.string().trim().max(500).optional(),
  monthlyThreshold: z.number().positive().max(100_000_000).optional(),
});

const EventsUnsubscribeParamsSchema = z.object({
  subscriptionId: z.string().trim().min(1).max(120),
});

const EventsListParamsSchema = z.object({
  eventType: z.enum(["order.created", "sales.threshold_reached"]).optional(),
  limit: z.number().int().min(1).max(50).optional().default(20),
  sinceEventId: z.string().trim().max(120).optional(),
});

export interface EventsExtensionDeps {
  getTenant: () => { orgId: string; userId: string; role: string; requestId: string } | undefined;
  getEnv: () => Record<string, any> | undefined;
  getUserStateNamespace: () => UserStateNamespaceLike;
  enforceWriteLimit: () => Promise<{ ok: true } | { ok: false; message: string }>;
}

export function attachEventsExtension(mcp: McpServer, deps: EventsExtensionDeps): void {
  const server = mcp.server as any;

  server.registerCapabilities({
    extensions: {
      [EVENTS_EXTENSION_ID]: {
        delivery: ["poll", "push", "webhook"],
        eventTypes: ["order.created", "sales.threshold_reached"],
      },
    },
  });

  // 1. events/subscribe — creates a tenant-scoped subscription in org:<orgId>:events DO
  server.setRequestHandler(
    "events/subscribe",
    { params: EventsSubscribeParamsSchema },
    async (params: z.infer<typeof EventsSubscribeParamsSchema>) => {
      const tenant = deps.getTenant();
      if (!tenant) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Unauthorized: missing tenant context");
      }

      const limit = await deps.enforceWriteLimit();
      if (!limit.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, limit.message);
      }

      if (params.monthlyThreshold !== undefined && tenant.role.toLowerCase() !== "admin") {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Forbidden: only a company admin can change the monthly revenue threshold."
        );
      }

      let validatedWebhookUrl: string | undefined;
      if (params.deliveryMode === "webhook") {
        if (!params.webhookUrl) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "webhookUrl is required when deliveryMode is 'webhook'."
          );
        }
        const check = validateWebhookUrl(params.webhookUrl);
        if (!check.ok) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid webhookUrl: ${check.reason}`);
        }
        validatedWebhookUrl = check.url;
      }

      const sub: EventSubscription = {
        subscription_id: `sub_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
        org_id: tenant.orgId,
        user_id: tenant.userId,
        event_types: [...new Set(params.eventTypes)] as DomainEventType[],
        delivery_mode: params.deliveryMode as EventDeliveryMode,
        ...(validatedWebhookUrl ? { webhook_url: validatedWebhookUrl } : {}),
        created_at: new Date().toISOString(),
      };

      const stub = getCompanyEventsStub(deps.getUserStateNamespace(), tenant.orgId);
      const saved = await callUpsertEventSubscription(stub, sub, params.monthlyThreshold);

      return {
        subscription: saved.subscription,
        monthly_threshold: saved.monthly_threshold ?? DEFAULT_MONTHLY_THRESHOLD_USD,
        cacheScope: "private",
      };
    }
  );

  // 2. events/unsubscribe — removes caller's (or admin's) subscription from org:<orgId>:events DO
  server.setRequestHandler(
    "events/unsubscribe",
    { params: EventsUnsubscribeParamsSchema },
    async (params: z.infer<typeof EventsUnsubscribeParamsSchema>) => {
      const tenant = deps.getTenant();
      if (!tenant) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Unauthorized: missing tenant context");
      }

      const limit = await deps.enforceWriteLimit();
      if (!limit.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, limit.message);
      }

      const stub = getCompanyEventsStub(deps.getUserStateNamespace(), tenant.orgId);
      try {
        const res = await callRemoveEventSubscription(
          stub,
          params.subscriptionId,
          tenant.userId,
          tenant.role.toLowerCase() === "admin"
        );
        return { subscriptionId: params.subscriptionId, removed: res.removed, cacheScope: "private" };
      } catch (err: unknown) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  );

  // 3. events/list — poll endpoint returning tenant-scoped recent events (private cacheScope)
  server.setRequestHandler(
    "events/list",
    { params: EventsListParamsSchema },
    async (params: z.infer<typeof EventsListParamsSchema>) => {
      const tenant = deps.getTenant();
      if (!tenant) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Unauthorized: missing tenant context");
      }

      const events = await listRecentEventsForOrg(
        deps.getEnv(),
        deps.getUserStateNamespace(),
        tenant.orgId,
        {
          eventType: params.eventType,
          limit: params.limit,
          sinceEventId: params.sinceEventId,
        }
      );

      const stub = getCompanyEventsStub(deps.getUserStateNamespace(), tenant.orgId);
      const state = await callGetCompanyEventsState(stub);

      return {
        orgId: tenant.orgId,
        events,
        active_subscriptions: state.subscriptions.length,
        monthly_threshold: state.monthly_threshold ?? DEFAULT_MONTHLY_THRESHOLD_USD,
        cacheScope: "private",
      };
    }
  );
}
