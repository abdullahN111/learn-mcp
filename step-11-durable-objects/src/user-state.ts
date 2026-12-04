export const MAX_WRITES_PER_MINUTE = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_DRAFT_ITEMS = 100;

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
      const result = await this.serialize(() => this.checkRateLimit());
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

    return new Response("Not found", { status: 404 });
  }

  private async checkRateLimit(): Promise<RateLimitResult> {
    const now = this.nowFn();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const stored = (await this.ctx.storage.get<number[]>("rate_limit")) ?? [];
    const active = stored.filter((ts) => ts > cutoff);

    if (active.length >= MAX_WRITES_PER_MINUTE) {
      const oldest = active[0];
      const resetMs = oldest + RATE_LIMIT_WINDOW_MS;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - now) / 1000));
      // Persist pruned window so stale entries do not linger
      if (active.length !== stored.length) {
        await this.ctx.storage.put("rate_limit", active);
      }
      return {
        allowed: false,
        limit: MAX_WRITES_PER_MINUTE,
        remaining: 0,
        retryAfterSeconds,
        resetAt: new Date(resetMs).toISOString(),
      };
    }

    active.push(now);
    await this.ctx.storage.put("rate_limit", active);
    const resetMs = active[0] + RATE_LIMIT_WINDOW_MS;

    return {
      allowed: true,
      limit: MAX_WRITES_PER_MINUTE,
      remaining: MAX_WRITES_PER_MINUTE - active.length,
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
