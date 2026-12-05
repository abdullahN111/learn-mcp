/**
 * Step 21 Capstone Durable Object — `InventoryUserState`
 *
 * SOLE module allowed to construct Durable Object handles (`idFromName`, RULE-2):
 *  - `org:<orgId>:user:<userId>` -> Per-user multi-turn PO Draft + read/write rate limits
 *  - `org:<orgId>`               -> Serialized per-company monthly billing usage counter
 *  - `org:<orgId>:events`        -> Company inventory event webhook subscription config
 */
import { DurableObject } from "cloudflare:workers";

export const WRITE_LIMIT_PER_MIN = 20;
export const READ_LIMIT_PER_MIN = 120;
const WINDOW_MS = 60_000;

export interface PoDraftItem {
  sku: string;
  product_name: string;
  quantity: number;
  unit_cost: number;
}

export interface PoDraftState {
  supplier_id: string | null;
  supplier_name: string | null;
  notes: string;
  items: PoDraftItem[];
  updated_at: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export interface MonthlyUsageState {
  month: string;
  used: number;
  limit: number;
  remaining: number;
  resets_at: string;
}

export interface MonthlyUsageConsumeResult extends MonthlyUsageState {
  allowed: boolean;
}

export interface CompanyWebhookConfig {
  webhook_url: string | null;
  enabled_types: string[];
  updated_at: string | null;
}

export function userStateObjectName(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}`;
}

export function companyUsageObjectName(orgId: string): string {
  return `org:${orgId}`;
}

export function companyEventsObjectName(orgId: string): string {
  return `org:${orgId}:events`;
}

export interface UserStateStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface UserStateNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): UserStateStubLike;
}

export function getUserStateStub(ns: UserStateNamespaceLike, orgId: string, userId: string): UserStateStubLike {
  return ns.get(ns.idFromName(userStateObjectName(orgId, userId)));
}

export function getCompanyUsageStub(ns: UserStateNamespaceLike, orgId: string): UserStateStubLike {
  return ns.get(ns.idFromName(companyUsageObjectName(orgId)));
}

export function getCompanyEventsStub(ns: UserStateNamespaceLike, orgId: string): UserStateStubLike {
  return ns.get(ns.idFromName(companyEventsObjectName(orgId)));
}

function currentMonthKey(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

function nextMonthResetIso(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1, 0, 0, 0, 0)).toISOString();
}

function emptyDraft(): PoDraftState {
  return {
    supplier_id: null,
    supplier_name: null,
    notes: "",
    items: [],
    updated_at: new Date().toISOString(),
  };
}

class InventoryStateCore {
  private draft: PoDraftState = emptyDraft();
  private writeHits: number[] = [];
  private readHits: number[] = [];
  private monthlyUsage: { month: string; used: number } = { month: currentMonthKey(), used: 0 };
  private webhookConfig: CompanyWebhookConfig = {
    webhook_url: null,
    enabled_types: ["stock.low", "po.approved", "delivery.received"],
    updated_at: null,
  };
  private loaded = false;

  constructor(private readonly storage?: DurableObjectStorage) {}

  private async ensureLoaded(): Promise<void> {
    if (this.loaded || !this.storage) return;
    const saved = await this.storage.get<any>([
      "po_draft",
      "write_hits",
      "read_hits",
      "monthly_usage",
      "webhook_config",
    ]);
    if (saved.get("po_draft")) this.draft = saved.get("po_draft");
    if (saved.get("write_hits")) this.writeHits = saved.get("write_hits");
    if (saved.get("read_hits")) this.readHits = saved.get("read_hits");
    if (saved.get("monthly_usage")) this.monthlyUsage = saved.get("monthly_usage");
    if (saved.get("webhook_config")) this.webhookConfig = saved.get("webhook_config");
    this.loaded = true;
  }

  private async save(key: string, val: unknown): Promise<void> {
    if (this.storage) {
      await this.storage.put(key, val);
    }
  }

  async handle(request: Request): Promise<Response> {
    await this.ensureLoaded();
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/draft/get") {
      return Response.json(this.draft);
    }

    if (path === "/draft/add" && request.method === "POST") {
      const body = (await request.json()) as {
        supplier_id: string;
        supplier_name: string;
        item: PoDraftItem;
        notes?: string;
      };
      if (this.draft.supplier_id && this.draft.supplier_id !== body.supplier_id) {
        return Response.json(
          {
            error: `Your current PO draft is for supplier '${this.draft.supplier_name}' (${this.draft.supplier_id}). Submit or clear it before adding items from '${body.supplier_name}'.`,
          },
          { status: 409 }
        );
      }
      this.draft.supplier_id = body.supplier_id;
      this.draft.supplier_name = body.supplier_name;
      if (body.notes !== undefined) this.draft.notes = body.notes;
      const existing = this.draft.items.find((it) => it.sku === body.item.sku);
      if (existing) {
        existing.quantity += body.item.quantity;
        existing.unit_cost = body.item.unit_cost;
      } else {
        this.draft.items.push(body.item);
      }
      this.draft.updated_at = new Date().toISOString();
      await this.save("po_draft", this.draft);
      return Response.json(this.draft);
    }

    if (path === "/draft/clear" && request.method === "POST") {
      this.draft = emptyDraft();
      await this.save("po_draft", this.draft);
      return Response.json(this.draft);
    }

    if (path === "/rate-limit/check" && request.method === "POST") {
      const { kind } = (await request.json()) as { kind: "read" | "write" };
      const now = Date.now();
      const limit = kind === "write" ? WRITE_LIMIT_PER_MIN : READ_LIMIT_PER_MIN;
      const hits = (kind === "write" ? this.writeHits : this.readHits).filter((t) => now - t < WINDOW_MS);
      if (hits.length >= limit) {
        const oldest = hits[0] ?? now;
        const retryMs = Math.max(1000, WINDOW_MS - (now - oldest));
        return Response.json({
          allowed: false,
          remaining: 0,
          limit,
          retryAfterSeconds: Math.ceil(retryMs / 1000),
          resetAt: new Date(oldest + WINDOW_MS).toISOString(),
        } satisfies RateLimitResult);
      }
      hits.push(now);
      if (kind === "write") {
        this.writeHits = hits;
        await this.save("write_hits", hits);
      } else {
        this.readHits = hits;
        await this.save("read_hits", hits);
      }
      return Response.json({
        allowed: true,
        remaining: Math.max(0, limit - hits.length),
        limit,
        retryAfterSeconds: 0,
        resetAt: new Date(now + WINDOW_MS).toISOString(),
      } satisfies RateLimitResult);
    }

    if (path === "/usage/get" && request.method === "POST") {
      const { limit } = (await request.json()) as { limit: number };
      const month = currentMonthKey();
      if (this.monthlyUsage.month !== month) {
        this.monthlyUsage = { month, used: 0 };
        await this.save("monthly_usage", this.monthlyUsage);
      }
      return Response.json({
        month,
        used: this.monthlyUsage.used,
        limit,
        remaining: Math.max(0, limit - this.monthlyUsage.used),
        resets_at: nextMonthResetIso(month),
      } satisfies MonthlyUsageState);
    }

    if (path === "/usage/consume" && request.method === "POST") {
      const { limit, cost = 1 } = (await request.json()) as { limit: number; cost?: number };
      const month = currentMonthKey();
      if (this.monthlyUsage.month !== month) {
        this.monthlyUsage = { month, used: 0 };
      }
      const nextUsed = this.monthlyUsage.used + cost;
      if (nextUsed > limit) {
        return Response.json({
          allowed: false,
          month,
          used: this.monthlyUsage.used,
          limit,
          remaining: Math.max(0, limit - this.monthlyUsage.used),
          resets_at: nextMonthResetIso(month),
        } satisfies MonthlyUsageConsumeResult);
      }
      this.monthlyUsage = { month, used: nextUsed };
      await this.save("monthly_usage", this.monthlyUsage);
      return Response.json({
        allowed: true,
        month,
        used: this.monthlyUsage.used,
        limit,
        remaining: Math.max(0, limit - this.monthlyUsage.used),
        resets_at: nextMonthResetIso(month),
      } satisfies MonthlyUsageConsumeResult);
    }

    if (path === "/events/config/get") {
      return Response.json(this.webhookConfig);
    }

    if (path === "/events/config/set" && request.method === "POST") {
      const body = (await request.json()) as { webhook_url: string | null; enabled_types?: string[] };
      this.webhookConfig = {
        webhook_url: body.webhook_url,
        enabled_types: body.enabled_types ?? this.webhookConfig.enabled_types,
        updated_at: new Date().toISOString(),
      };
      await this.save("webhook_config", this.webhookConfig);
      return Response.json(this.webhookConfig);
    }

    return new Response("Not Found", { status: 404 });
  }
}

export class InventoryUserState extends DurableObject {
  private readonly core: InventoryStateCore;
  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env);
    this.core = new InventoryStateCore(ctx.storage);
  }
  async fetch(request: Request): Promise<Response> {
    return this.core.handle(request);
  }
}

export class InMemoryUserStateNamespace implements UserStateNamespaceLike {
  private readonly objects = new Map<string, InventoryStateCore>();
  idFromName(name: string): string {
    return name;
  }
  get(id: unknown): UserStateStubLike {
    const key = String(id);
    let core = this.objects.get(key);
    if (!core) {
      core = new InventoryStateCore();
      this.objects.set(key, core);
    }
    return {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        core!.handle(input instanceof Request ? input : new Request(input, init)),
    };
  }
  clear(): void {
    this.objects.clear();
  }
}

// Helper RPC callers
export async function callGetPoDraft(stub: UserStateStubLike): Promise<PoDraftState> {
  const res = await stub.fetch("https://do/draft/get");
  return res.json();
}

export async function callAddToPoDraft(
  stub: UserStateStubLike,
  payload: { supplier_id: string; supplier_name: string; item: PoDraftItem; notes?: string }
): Promise<{ ok: true; draft: PoDraftState } | { ok: false; error: string }> {
  const res = await stub.fetch("https://do/draft/add", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as any;
  if (!res.ok) return { ok: false, error: String(data.error || "Failed to update draft") };
  return { ok: true, draft: data as PoDraftState };
}

export async function callClearPoDraft(stub: UserStateStubLike): Promise<PoDraftState> {
  const res = await stub.fetch("https://do/draft/clear", { method: "POST" });
  return res.json();
}

export async function callCheckRateLimit(stub: UserStateStubLike, kind: "read" | "write"): Promise<RateLimitResult> {
  const res = await stub.fetch("https://do/rate-limit/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind }),
  });
  return res.json();
}

export async function callGetMonthlyUsage(stub: UserStateStubLike, limit: number): Promise<MonthlyUsageState> {
  const res = await stub.fetch("https://do/usage/get", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ limit }),
  });
  return res.json();
}

export async function callConsumeMonthlyUsage(
  stub: UserStateStubLike,
  limit: number,
  cost = 1
): Promise<MonthlyUsageConsumeResult> {
  const res = await stub.fetch("https://do/usage/consume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ limit, cost }),
  });
  return res.json();
}

export async function callGetCompanyWebhookConfig(stub: UserStateStubLike): Promise<CompanyWebhookConfig> {
  const res = await stub.fetch("https://do/events/config/get");
  return res.json();
}

export async function callSetCompanyWebhookConfig(
  stub: UserStateStubLike,
  payload: { webhook_url: string | null; enabled_types?: string[] }
): Promise<CompanyWebhookConfig> {
  const res = await stub.fetch("https://do/events/config/set", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}
