export const MAX_WRITES_PER_MINUTE = 20;
export const MAX_READS_PER_MINUTE = 120;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_DRAFT_ITEMS = 100;
export const MAX_EVENT_SUBSCRIPTIONS = 50;
export const MAX_RECENT_EVENTS = 100;
export const MAX_SEEN_EVENT_IDS = 500;

export type EventDeliveryMode = "poll" | "push" | "webhook";
export type DomainEventType = "order.created" | "sales.threshold_reached";

export interface EventSubscription {
  subscription_id: string;
  org_id: string;
  user_id: string;
  event_types: DomainEventType[];
  delivery_mode: EventDeliveryMode;
  webhook_url?: string;
  created_at: string;
}

export interface StoredDomainEvent {
  event_id: string;
  event_type: DomainEventType;
  org_id: string;
  user_id: string;
  request_id: string;
  occurred_at: string;
  payload: Record<string, unknown>;
}

export interface CompanyEventsState {
  subscriptions: EventSubscription[];
  monthly_threshold: number | null;
  last_threshold_sent_by_month: Record<string, number>;
  recent_events: StoredDomainEvent[];
  seen_count: number;
}

export interface DeliverEventResult {
  duplicate: boolean;
  delivered_to: number;
  webhook_subscriptions: EventSubscription[];
}

export interface DraftLineItem {
  product_id: string;
  quantity: number;
  unit_price: number;
}

export interface DraftOrder {
  customer_id?: string;
  items: DraftLineItem[];
  notes?: string;
  updated_at: string;
}

export interface MonthlyUsageResult {
  allowed: boolean;
  month: string;
  used: number;
  limit: number;
  remaining: number;
  cost_units: number;
  resets_at: string;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export interface DraftViewResult {
  draft: DraftOrder | null;
  expires_at: string | null;
  item_count: number;
  estimated_total: number;
}

export interface AddToDraftInput {
  customer_id?: string;
  items?: DraftLineItem[];
  notes?: string;
}

/**
 * Minimal storage contract implemented by both Cloudflare's DurableObjectStorage
 * and our in-memory test harness, so the real UserState class runs identically
 * in production Cloudflare Workers and Node Vitest.
 */
export interface UserStateStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  getAlarm(): Promise<number | null>;
}

export interface UserStateContext {
  storage: UserStateStorage;
}

/**
 * Builds the canonical Durable Object name from the verified tenant context.
 * The company and user IDs ALWAYS come from the verified token — never tool input —
 * so two users with the same userId in different companies never share an object.
 */
export function tenantObjectName(tenant: { orgId: string; userId: string }): string {
  const safeOrg = tenant.orgId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeUser = tenant.userId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `org:${safeOrg}:user:${safeUser}`;
}

/**
 * Builds the canonical company-scoped Durable Object name for event fan-out,
 * subscriptions, monthly threshold tracking, and deduplication.
 * Strictly isolated per verified orgId (never from tool input).
 */
export function companyEventsObjectName(orgId: string): string {
  const safeOrg = orgId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `org:${safeOrg}:events`;
}

/**
 * Builds the canonical company-scoped Durable Object name for exact monthly
 * billing usage metering (`org:<orgId>`). Strictly isolated per verified orgId
 * so one company's usage NEVER counts against another's, and serialized inside
 * the DO so concurrent tool calls can never slip past the company's plan limit.
 */
export function companyUsageObjectName(orgId: string): string {
  const safeOrg = orgId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `org:${safeOrg}`;
}

function currentBillingMonthInfo(nowMs: number): { month: string; resetsAt: string } {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const monthIdx = d.getUTCMonth();
  const month = `${year}-${String(monthIdx + 1).padStart(2, "0")}`;
  const nextMonth = new Date(Date.UTC(year, monthIdx + 1, 1, 0, 0, 0, 0));
  return { month, resetsAt: nextMonth.toISOString() };
}

function summarizeDraft(draft: DraftOrder | null, alarmMs: number | null): DraftViewResult {
  if (!draft) {
    return {
      draft: null,
      expires_at: null,
      item_count: 0,
      estimated_total: 0,
    };
  }
  const estimatedTotal = draft.items.reduce(
    (sum, item) => sum + item.quantity * item.unit_price,
    0
  );
  return {
    draft,
    expires_at: alarmMs ? new Date(alarmMs).toISOString() : null,
    item_count: draft.items.reduce((sum, item) => sum + item.quantity, 0),
    estimated_total: Number(estimatedTotal.toFixed(2)),
  };
}

/**
 * Per-user Cloudflare Durable Object holding strongly consistent draft-order
 * state and an exact sliding-window write rate limiter (20 writes / minute).
 *
 * The /mcp handler itself stays stateless (createMcpHandler); this Durable Object
 * holds short-lived application state behind the verified (orgId, userId) handle.
 */
export class UserState {
  private readonly ctx: UserStateContext;
  private readonly nowFn: () => number;
  private queue: Promise<void> = Promise.resolve();

  constructor(ctx: UserStateContext, _env?: Record<string, unknown>, nowFn?: () => number) {
    this.ctx = ctx;
    this.nowFn = nowFn ?? (() => Date.now());
  }

  /**
   * Serializes read-modify-write storage turns so truly simultaneous calls
   * cannot interleave between storage.get() and storage.put().
   */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/rate-limit/check" && request.method === "POST") {
      const result = await this.serialize(() => this.checkRateLimit("rate_limit", MAX_WRITES_PER_MINUTE));
      return Response.json(result);
    }

    if (url.pathname === "/rate-limit/read-check" && request.method === "POST") {
      const result = await this.serialize(() => this.checkRateLimit("read_rate_limit", MAX_READS_PER_MINUTE));
      return Response.json(result);
    }

    if (url.pathname === "/draft" && request.method === "GET") {
      const result = await this.serialize(() => this.getDraft());
      return Response.json(result);
    }

    if (url.pathname === "/draft/add" && request.method === "POST") {
      const body = (await request.json()) as AddToDraftInput;
      try {
        const result = await this.serialize(() => this.addToDraft(body));
        return Response.json(result);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return Response.json({ error: msg }, { status: 400 });
      }
    }

    if (url.pathname === "/draft/clear" && request.method === "POST") {
      const result = await this.serialize(() => this.clearDraft());
      return Response.json(result);
    }

    // --- Step 15: Company-scoped Events Hub routes (org:<orgId>:events) ---
    if (url.pathname === "/events/state" && request.method === "GET") {
      const result = await this.serialize(() => this.getEventsState());
      return Response.json(result);
    }

    if (url.pathname === "/events/subscribe" && request.method === "POST") {
      const body = (await request.json()) as {
        subscription: EventSubscription;
        monthly_threshold?: number;
      };
      try {
        const result = await this.serialize(() =>
          this.upsertSubscription(body.subscription, body.monthly_threshold)
        );
        return Response.json(result);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return Response.json({ error: msg }, { status: 400 });
      }
    }

    if (url.pathname === "/events/unsubscribe" && request.method === "POST") {
      const body = (await request.json()) as {
        subscription_id: string;
        user_id: string;
        is_admin: boolean;
      };
      try {
        const result = await this.serialize(() =>
          this.removeSubscription(body.subscription_id, body.user_id, body.is_admin)
        );
        return Response.json(result);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return Response.json({ error: msg }, { status: 403 });
      }
    }

    if (url.pathname === "/events/threshold" && request.method === "POST") {
      const body = (await request.json()) as { monthly_threshold: number };
      const result = await this.serialize(() => this.setMonthlyThreshold(body.monthly_threshold));
      return Response.json(result);
    }

    if (url.pathname === "/events/deliver" && request.method === "POST") {
      const body = (await request.json()) as { event: StoredDomainEvent };
      const result = await this.serialize(() => this.deliverEvent(body.event));
      return Response.json(result);
    }

    if (url.pathname === "/events/recent" && request.method === "GET") {
      const eventType = url.searchParams.get("eventType") || undefined;
      const limit = Math.min(MAX_RECENT_EVENTS, Math.max(1, Number(url.searchParams.get("limit") || 20)));
      const result = await this.serialize(() => this.getRecentEvents(eventType, limit));
      return Response.json(result);
    }

    // --- Step 20: Company-scoped Monthly Billing Usage Counter (org:<orgId>) ---
    if (url.pathname === "/usage/get" && request.method === "GET") {
      const limit = Math.max(0, Number(url.searchParams.get("limit") || 50));
      const result = await this.serialize(() => this.getMonthlyUsage(limit));
      return Response.json(result);
    }

    if (url.pathname === "/usage/consume" && request.method === "POST") {
      const body = (await request.json()) as { limit: number; costUnits?: number };
      const limit = Math.max(0, Number(body?.limit ?? 50));
      const costUnits = Math.max(1, Math.min(1000, Math.floor(Number(body?.costUnits ?? 1))));
      const result = await this.serialize(() => this.consumeMonthlyUsage(limit, costUnits));
      return Response.json(result);
    }

    if (url.pathname === "/usage/reset" && request.method === "POST") {
      const result = await this.serialize(() => this.resetMonthlyUsage());
      return Response.json(result);
    }

    return new Response("Not found", { status: 404 });
  }

  private async checkRateLimit(
    storageKey = "rate_limit",
    maxPerMinute = MAX_WRITES_PER_MINUTE
  ): Promise<RateLimitResult> {
    const now = this.nowFn();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const stored = (await this.ctx.storage.get<number[]>(storageKey)) ?? [];
    const active = stored.filter((ts) => ts > cutoff);

    if (active.length >= maxPerMinute) {
      const oldest = active[0];
      const resetMs = oldest + RATE_LIMIT_WINDOW_MS;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - now) / 1000));
      if (active.length !== stored.length) {
        await this.ctx.storage.put(storageKey, active);
      }
      return {
        allowed: false,
        limit: maxPerMinute,
        remaining: 0,
        retryAfterSeconds,
        resetAt: new Date(resetMs).toISOString(),
      };
    }

    active.push(now);
    await this.ctx.storage.put(storageKey, active);
    const resetMs = active[0] + RATE_LIMIT_WINDOW_MS;

    return {
      allowed: true,
      limit: maxPerMinute,
      remaining: maxPerMinute - active.length,
      retryAfterSeconds: 0,
      resetAt: new Date(resetMs).toISOString(),
    };
  }

  private async getDraft(): Promise<DraftViewResult> {
    const draft = (await this.ctx.storage.get<DraftOrder>("draft")) ?? null;
    const alarmMs = await this.ctx.storage.getAlarm();
    return summarizeDraft(draft, alarmMs);
  }

  private async addToDraft(input: AddToDraftInput): Promise<DraftViewResult> {
    const now = this.nowFn();
    const existing = (await this.ctx.storage.get<DraftOrder>("draft")) ?? {
      items: [],
      updated_at: new Date(now).toISOString(),
    };

    const nextItems: DraftLineItem[] = existing.items.map((it) => ({ ...it }));

    if (input.items) {
      for (const incoming of input.items) {
        const match = nextItems.find(
          (it) =>
            it.product_id === incoming.product_id &&
            Math.abs(it.unit_price - incoming.unit_price) < 0.0001
        );
        if (match) {
          match.quantity += incoming.quantity;
        } else {
          if (nextItems.length >= MAX_DRAFT_ITEMS) {
            throw new Error(`Draft order cannot exceed ${MAX_DRAFT_ITEMS} distinct line items.`);
          }
          nextItems.push({
            product_id: incoming.product_id,
            quantity: incoming.quantity,
            unit_price: incoming.unit_price,
          });
        }
      }
    }

    const updated: DraftOrder = {
      ...(input.customer_id !== undefined
        ? { customer_id: input.customer_id }
        : existing.customer_id
          ? { customer_id: existing.customer_id }
          : {}),
      items: nextItems,
      ...(input.notes !== undefined
        ? { notes: input.notes }
        : existing.notes
          ? { notes: existing.notes }
          : {}),
      updated_at: new Date(now).toISOString(),
    };

    const alarmMs = now + DRAFT_TTL_MS;
    await this.ctx.storage.put("draft", updated);
    await this.ctx.storage.setAlarm(alarmMs);

    return summarizeDraft(updated, alarmMs);
  }

  private async clearDraft(): Promise<{ cleared: boolean }> {
    const existed = await this.ctx.storage.delete("draft");
    await this.ctx.storage.deleteAlarm();
    return { cleared: existed };
  }

  private async getEventsState(): Promise<CompanyEventsState> {
    const subscriptions = (await this.ctx.storage.get<EventSubscription[]>("events_subs")) ?? [];
    const monthlyThreshold = (await this.ctx.storage.get<number>("events_threshold")) ?? null;
    const lastSent =
      (await this.ctx.storage.get<Record<string, number>>("events_last_threshold_sent")) ?? {};
    const recentEvents = (await this.ctx.storage.get<StoredDomainEvent[]>("events_recent")) ?? [];
    const seenIds = (await this.ctx.storage.get<string[]>("events_seen_ids")) ?? [];
    return {
      subscriptions,
      monthly_threshold: monthlyThreshold,
      last_threshold_sent_by_month: lastSent,
      recent_events: recentEvents,
      seen_count: seenIds.length,
    };
  }

  private async upsertSubscription(
    sub: EventSubscription,
    monthlyThreshold?: number
  ): Promise<{ subscription: EventSubscription; monthly_threshold: number | null }> {
    const subs = (await this.ctx.storage.get<EventSubscription[]>("events_subs")) ?? [];
    const idx = subs.findIndex((s) => s.subscription_id === sub.subscription_id);
    if (idx >= 0) {
      subs[idx] = sub;
    } else {
      if (subs.length >= MAX_EVENT_SUBSCRIPTIONS) {
        throw new Error(`Company cannot exceed ${MAX_EVENT_SUBSCRIPTIONS} event subscriptions.`);
      }
      subs.push(sub);
    }
    await this.ctx.storage.put("events_subs", subs);
    let storedThreshold = (await this.ctx.storage.get<number>("events_threshold")) ?? null;
    if (typeof monthlyThreshold === "number" && Number.isFinite(monthlyThreshold) && monthlyThreshold > 0) {
      storedThreshold = Number(monthlyThreshold.toFixed(2));
      await this.ctx.storage.put("events_threshold", storedThreshold);
    }
    return { subscription: sub, monthly_threshold: storedThreshold };
  }

  private async removeSubscription(
    subscriptionId: string,
    callerUserId: string,
    isAdmin: boolean
  ): Promise<{ removed: boolean }> {
    const subs = (await this.ctx.storage.get<EventSubscription[]>("events_subs")) ?? [];
    const existing = subs.find((s) => s.subscription_id === subscriptionId);
    if (!existing) return { removed: false };
    if (existing.user_id !== callerUserId && !isAdmin) {
      throw new Error("Forbidden: only the subscriber or a company admin can remove this subscription.");
    }
    const next = subs.filter((s) => s.subscription_id !== subscriptionId);
    await this.ctx.storage.put("events_subs", next);
    return { removed: true };
  }

  private async setMonthlyThreshold(monthlyThreshold: number): Promise<{ monthly_threshold: number }> {
    const rounded = Number(monthlyThreshold.toFixed(2));
    await this.ctx.storage.put("events_threshold", rounded);
    return { monthly_threshold: rounded };
  }

  private async deliverEvent(event: StoredDomainEvent): Promise<DeliverEventResult> {
    const seenIds = (await this.ctx.storage.get<string[]>("events_seen_ids")) ?? [];
    if (seenIds.includes(event.event_id)) {
      return { duplicate: true, delivered_to: 0, webhook_subscriptions: [] };
    }

    const nextSeen = [...seenIds, event.event_id].slice(-MAX_SEEN_EVENT_IDS);
    await this.ctx.storage.put("events_seen_ids", nextSeen);

    const recent = (await this.ctx.storage.get<StoredDomainEvent[]>("events_recent")) ?? [];
    const nextRecent = [event, ...recent].slice(0, MAX_RECENT_EVENTS);
    await this.ctx.storage.put("events_recent", nextRecent);

    if (event.event_type === "sales.threshold_reached") {
      const month = String(event.payload?.month || "");
      const threshold = Number(event.payload?.threshold || 0);
      if (month && threshold > 0) {
        const lastSent =
          (await this.ctx.storage.get<Record<string, number>>("events_last_threshold_sent")) ?? {};
        lastSent[month] = threshold;
        await this.ctx.storage.put("events_last_threshold_sent", lastSent);
      }
    }

    const subs = (await this.ctx.storage.get<EventSubscription[]>("events_subs")) ?? [];
    const matching = subs.filter((s) => s.event_types.includes(event.event_type));
    const webhookSubs = matching.filter(
      (s) => s.delivery_mode === "webhook" && typeof s.webhook_url === "string" && s.webhook_url.length > 0
    );

    return {
      duplicate: false,
      delivered_to: matching.length,
      webhook_subscriptions: webhookSubs,
    };
  }

  private async getRecentEvents(
    eventType: string | undefined,
    limit: number
  ): Promise<{ events: StoredDomainEvent[] }> {
    const recent = (await this.ctx.storage.get<StoredDomainEvent[]>("events_recent")) ?? [];
    const filtered = eventType ? recent.filter((e) => e.event_type === eventType) : recent;
    return { events: filtered.slice(0, limit) };
  }

  private async getMonthlyUsage(limit: number): Promise<MonthlyUsageResult> {
    const { month, resetsAt } = currentBillingMonthInfo(this.nowFn());
    const key = `usage:${month}`;
    const used = (await this.ctx.storage.get<number>(key)) ?? 0;
    return {
      allowed: used < limit,
      month,
      used,
      limit,
      remaining: Math.max(0, limit - used),
      cost_units: 0,
      resets_at: resetsAt,
    };
  }

  private async consumeMonthlyUsage(limit: number, costUnits: number): Promise<MonthlyUsageResult> {
    const { month, resetsAt } = currentBillingMonthInfo(this.nowFn());
    const key = `usage:${month}`;
    const used = (await this.ctx.storage.get<number>(key)) ?? 0;
    if (used + costUnits > limit) {
      return {
        allowed: false,
        month,
        used,
        limit,
        remaining: Math.max(0, limit - used),
        cost_units: costUnits,
        resets_at: resetsAt,
      };
    }
    const nextUsed = used + costUnits;
    await this.ctx.storage.put(key, nextUsed);
    return {
      allowed: true,
      month,
      used: nextUsed,
      limit,
      remaining: Math.max(0, limit - nextUsed),
      cost_units: costUnits,
      resets_at: resetsAt,
    };
  }

  private async resetMonthlyUsage(): Promise<{ reset: true }> {
    const { month } = currentBillingMonthInfo(this.nowFn());
    await this.ctx.storage.delete(`usage:${month}`);
    return { reset: true };
  }

  /**
   * Cloudflare Durable Object alarm handler: clears a draft that has remained
   * untouched for 24 hours. If a newer edit updated the draft before this alarm
   * fired, preserves the draft and re-schedules the alarm for the new deadline.
   */
  async alarm(): Promise<void> {
    await this.serialize(async () => {
      const draft = await this.ctx.storage.get<DraftOrder>("draft");
      if (!draft) return;

      const updatedMs = Date.parse(draft.updated_at);
      const now = this.nowFn();
      const expiryMs = updatedMs + DRAFT_TTL_MS;

      if (Number.isNaN(updatedMs) || now >= expiryMs) {
        await this.ctx.storage.delete("draft");
      } else {
        await this.ctx.storage.setAlarm(expiryMs);
      }
    });
  }
}

export interface UserStateStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface UserStateNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): UserStateStub;
}

/**
 * In-memory Durable Object namespace for Node Vitest tests.
 * Instantiates real UserState objects keyed by tenantObjectName() so tests
 * verify actual concurrency, tenant separation, storage, and alarm cleanup.
 */
export class InMemoryUserStateNamespace implements UserStateNamespaceLike {
  private readonly instances = new Map<
    string,
    { instance: UserState; storage: InMemoryStorage }
  >();
  private nowFn: () => number;

  constructor(nowFn?: () => number) {
    this.nowFn = nowFn ?? (() => Date.now());
  }

  setClock(nowFn: () => number): void {
    this.nowFn = nowFn;
  }

  idFromName(name: string): string {
    return name;
  }

  get(id: unknown): UserStateStub {
    const key = String(id);
    let record = this.instances.get(key);
    if (!record) {
      const storage = new InMemoryStorage();
      const instance = new UserState({ storage }, {}, () => this.nowFn());
      record = { instance, storage };
      this.instances.set(key, record);
    }
    return {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        return record!.instance.fetch(req);
      },
    };
  }

  getInstance(name: string): UserState | undefined {
    return this.instances.get(name)?.instance;
  }

  getAlarm(name: string): Promise<number | null> {
    return this.instances.get(name)?.storage.getAlarm() ?? Promise.resolve(null);
  }

  objectNames(): string[] {
    return [...this.instances.keys()];
  }

  clearAll(): void {
    this.instances.clear();
  }
}

class InMemoryStorage implements UserStateStorage {
  private readonly data = new Map<string, unknown>();
  private alarmTime: number | null = null;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const val = this.data.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarmTime = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
  }

  async deleteAlarm(): Promise<void> {
    this.alarmTime = null;
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmTime;
  }
}

// Helper client calls against a UserState Durable Object stub
export function getUserStateStub(
  namespace: UserStateNamespaceLike,
  tenant: { orgId: string; userId: string }
): UserStateStub {
  const objectName = tenantObjectName(tenant);
  const id = namespace.idFromName(objectName);
  return namespace.get(id);
}

export function getCompanyEventsStub(
  namespace: UserStateNamespaceLike,
  orgId: string
): UserStateStub {
  const objectName = companyEventsObjectName(orgId);
  const id = namespace.idFromName(objectName);
  return namespace.get(id);
}

export function getCompanyUsageStub(
  namespace: UserStateNamespaceLike,
  orgId: string
): UserStateStub {
  const objectName = companyUsageObjectName(orgId);
  const id = namespace.idFromName(objectName);
  return namespace.get(id);
}

export async function callGetMonthlyUsage(
  stub: UserStateStub,
  limit: number
): Promise<MonthlyUsageResult> {
  const res = await stub.fetch(`https://company-usage/usage/get?limit=${encodeURIComponent(String(limit))}`, {
    method: "GET",
  });
  return parseDoJson<MonthlyUsageResult>(res, "monthly usage read");
}

export async function callConsumeMonthlyUsage(
  stub: UserStateStub,
  limit: number,
  costUnits = 1
): Promise<MonthlyUsageResult> {
  const res = await stub.fetch("https://company-usage/usage/consume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ limit, costUnits }),
  });
  return parseDoJson<MonthlyUsageResult>(res, "monthly usage consume");
}

export async function callGetCompanyEventsState(stub: UserStateStub): Promise<CompanyEventsState> {
  const res = await stub.fetch("https://company-events/events/state", { method: "GET" });
  return parseDoJson<CompanyEventsState>(res, "events state read");
}

export async function callUpsertEventSubscription(
  stub: UserStateStub,
  subscription: EventSubscription,
  monthly_threshold?: number
): Promise<{ subscription: EventSubscription; monthly_threshold: number | null }> {
  const res = await stub.fetch("https://company-events/events/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription, monthly_threshold }),
  });
  return parseDoJson<{ subscription: EventSubscription; monthly_threshold: number | null }>(
    res,
    "event subscribe"
  );
}

export async function callRemoveEventSubscription(
  stub: UserStateStub,
  subscription_id: string,
  user_id: string,
  is_admin: boolean
): Promise<{ removed: boolean }> {
  const res = await stub.fetch("https://company-events/events/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription_id, user_id, is_admin }),
  });
  return parseDoJson<{ removed: boolean }>(res, "event unsubscribe");
}

export async function callSetMonthlyThreshold(
  stub: UserStateStub,
  monthly_threshold: number
): Promise<{ monthly_threshold: number }> {
  const res = await stub.fetch("https://company-events/events/threshold", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ monthly_threshold }),
  });
  return parseDoJson<{ monthly_threshold: number }>(res, "monthly threshold update");
}

export async function callDeliverCompanyEvent(
  stub: UserStateStub,
  event: StoredDomainEvent
): Promise<DeliverEventResult> {
  const res = await stub.fetch("https://company-events/events/deliver", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event }),
  });
  return parseDoJson<DeliverEventResult>(res, "event delivery");
}

export async function callGetRecentCompanyEvents(
  stub: UserStateStub,
  options?: { eventType?: string; limit?: number }
): Promise<{ events: StoredDomainEvent[] }> {
  const params = new URLSearchParams();
  if (options?.eventType) params.set("eventType", options.eventType);
  if (options?.limit) params.set("limit", String(options.limit));
  const qs = params.toString();
  const res = await stub.fetch(`https://company-events/events/recent${qs ? `?${qs}` : ""}`, {
    method: "GET",
  });
  return parseDoJson<{ events: StoredDomainEvent[] }>(res, "recent events read");
}

async function parseDoJson<T>(res: Response, action: string): Promise<T> {
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errBody = (await res.json()) as { error?: string };
      if (errBody?.error) detail = errBody.error;
    } catch {}
    throw new Error(`UserState ${action} failed: ${detail}`);
  }
  return (await res.json()) as T;
}

export async function callCheckRateLimit(stub: UserStateStub): Promise<RateLimitResult> {
  const res = await stub.fetch("https://user-state/rate-limit/check", { method: "POST" });
  return parseDoJson<RateLimitResult>(res, "rate-limit check");
}

export async function callCheckReadRateLimit(stub: UserStateStub): Promise<RateLimitResult> {
  const res = await stub.fetch("https://user-state/rate-limit/read-check", { method: "POST" });
  return parseDoJson<RateLimitResult>(res, "read rate-limit check");
}

export async function callGetDraft(stub: UserStateStub): Promise<DraftViewResult> {
  const res = await stub.fetch("https://user-state/draft", { method: "GET" });
  return parseDoJson<DraftViewResult>(res, "draft read");
}

export async function callAddToDraft(
  stub: UserStateStub,
  input: AddToDraftInput
): Promise<DraftViewResult> {
  const res = await stub.fetch("https://user-state/draft/add", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseDoJson<DraftViewResult>(res, "draft update");
}

export async function callClearDraft(stub: UserStateStub): Promise<{ cleared: boolean }> {
  const res = await stub.fetch("https://user-state/draft/clear", { method: "POST" });
  return parseDoJson<{ cleared: boolean }>(res, "draft clear");
}
