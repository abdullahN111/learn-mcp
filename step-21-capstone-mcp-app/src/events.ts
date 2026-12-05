/**
 * Step 21 Capstone Domain Events — Stockroom Inventory
 *
 * Emits `stock.low`, `po.approved`, and `delivery.received` via a transactional outbox
 * (`inv_domain_events` under Neon forced RLS) + Cloudflare Queue (`learn-mcp-step-21-events`)
 * + SSRF-guarded webhook delivery + plain polling fallback (`list_inventory_events`).
 */
import { hasTenantDatabase, runTenantTransaction, type TenantSqlClient } from "./tenant-db.js";
import { getCompanyEventsStub, callGetCompanyWebhookConfig, type UserStateNamespaceLike } from "./user-state.js";
import type { MessageBatchLike } from "./stock-imports.js";

export const EVENTS_QUEUE_NAME = "learn-mcp-step-21-events";
export const EVENTS_DLQ_NAME = "learn-mcp-step-21-events-dlq";
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

export type InventoryEventType = "stock.low" | "po.approved" | "delivery.received";

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface InventoryEventRecord {
  event_id: string;
  org_id: string;
  event_type: InventoryEventType;
  idempotency_key: string;
  payload: Record<string, unknown>;
  delivery_status: "pending" | "delivered" | "skipped" | "failed";
  delivery_attempts: number;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

export interface InventoryEventQueueMessage {
  event_id: string;
  event_type: InventoryEventType;
  idempotency_key: string;
  tenant: TenantEnvelope;
  payload: Record<string, unknown>;
  created_at: string;
}

export class InMemoryEventStore {
  readonly events: InventoryEventRecord[] = [];
  clear(): void {
    this.events.length = 0;
  }
}

export const testEventStore = new InMemoryEventStore();
export function resetTestEvents(): void {
  testEventStore.clear();
}

export function buildInventoryEvent(
  tenant: TenantEnvelope,
  eventType: InventoryEventType,
  idempotencyKey: string,
  payload: Record<string, unknown>
): InventoryEventQueueMessage {
  return {
    event_id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    event_type: eventType,
    idempotency_key: idempotencyKey,
    tenant,
    payload,
    created_at: new Date().toISOString(),
  };
}

export async function insertOutboxEventInTx(
  client: TenantSqlClient | null,
  evt: InventoryEventQueueMessage
): Promise<boolean> {
  if (!client) {
    if (testEventStore.events.some((e) => e.org_id === evt.tenant.orgId && e.idempotency_key === evt.idempotency_key)) {
      return false;
    }
    testEventStore.events.unshift({
      event_id: evt.event_id,
      org_id: evt.tenant.orgId,
      event_type: evt.event_type,
      idempotency_key: evt.idempotency_key,
      payload: evt.payload,
      delivery_status: "pending",
      delivery_attempts: 0,
      last_error: null,
      created_at: evt.created_at,
      delivered_at: null,
    });
    return true;
  }

  const res = await client.query(
    `INSERT INTO inv_domain_events (org_id, event_id, event_type, idempotency_key, payload_json, delivery_status)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'pending')
     ON CONFLICT (org_id, idempotency_key) DO NOTHING
     RETURNING event_id;`,
    [evt.tenant.orgId, evt.event_id, evt.event_type, evt.idempotency_key, JSON.stringify(evt.payload)]
  );
  return res.rows.length > 0;
}

export async function publishEventsToQueue(
  env: Record<string, any> | undefined,
  events: InventoryEventQueueMessage[]
): Promise<void> {
  if (!env?.DOMAIN_EVENTS_QUEUE || events.length === 0) return;
  for (const evt of events) {
    await env.DOMAIN_EVENTS_QUEUE.send(evt);
  }
}

export async function listEventsForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  eventType?: InventoryEventType,
  limit = 20
): Promise<InventoryEventRecord[]> {
  if (!hasTenantDatabase(env)) {
    return testEventStore.events
      .filter((e) => e.org_id === orgId && (!eventType || e.event_type === eventType))
      .slice(0, limit);
  }
  return runTenantTransaction(env, orgId, "events.list", async (client) => {
    const res = await client.query(
      `SELECT event_id, org_id, event_type, idempotency_key, payload_json, delivery_status,
              delivery_attempts, last_error, created_at, delivered_at
       FROM inv_domain_events
       WHERE org_id = $1 AND ($2::text IS NULL OR event_type = $2)
       ORDER BY created_at DESC
       LIMIT $3;`,
      [orgId, eventType ?? null, limit]
    );
    return res.rows.map((r) => ({
      event_id: String(r.event_id),
      org_id: String(r.org_id),
      event_type: r.event_type as InventoryEventType,
      idempotency_key: String(r.idempotency_key),
      payload: (r.payload_json as Record<string, unknown>) ?? {},
      delivery_status: r.delivery_status as InventoryEventRecord["delivery_status"],
      delivery_attempts: Number(r.delivery_attempts ?? 0),
      last_error: r.last_error ? String(r.last_error) : null,
      created_at: new Date(r.created_at).toISOString(),
      delivered_at: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
    }));
  });
}

// SSRF guard for outbound company webhooks (HTTPS only, blocks private/loopback/metadata IPs)
export function validateWebhookUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "Invalid webhook URL format." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Webhook URL must use HTTPS." };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return { ok: false, reason: "Webhook URL may not target loopback, metadata, or private network addresses." };
  }
  return { ok: true, url: parsed.toString() };
}

export async function handleInventoryEventsQueue(
  batch: MessageBatchLike<InventoryEventQueueMessage>,
  env: Record<string, any>,
  opts: { fallbackNamespace: UserStateNamespaceLike; fetchFn?: typeof fetch }
): Promise<void> {
  const ns = (env?.USER_STATE as UserStateNamespaceLike | undefined) ?? opts.fallbackNamespace;
  const doFetch = opts.fetchFn ?? fetch;

  for (const msg of batch.messages) {
    const evt = msg.body;
    const stub = getCompanyEventsStub(ns, evt.tenant.orgId);
    const cfg = await callGetCompanyWebhookConfig(stub);
    if (!cfg.webhook_url || !cfg.enabled_types.includes(evt.event_type)) {
      await markEventDelivery(env, evt.tenant.orgId, evt.event_id, "skipped", null);
      msg.ack();
      continue;
    }

    const urlCheck = validateWebhookUrl(cfg.webhook_url);
    if (!urlCheck.ok) {
      await markEventDelivery(env, evt.tenant.orgId, evt.event_id, "failed", urlCheck.reason);
      msg.ack();
      continue;
    }

    try {
      const res = await doFetch(urlCheck.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Stockroom-Event": evt.event_type },
        body: JSON.stringify({
          event_id: evt.event_id,
          event_type: evt.event_type,
          org_id: evt.tenant.orgId,
          created_at: evt.created_at,
          payload: evt.payload,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await markEventDelivery(env, evt.tenant.orgId, evt.event_id, "delivered", null);
      msg.ack();
    } catch (err) {
      await markEventDelivery(env, evt.tenant.orgId, evt.event_id, "failed", String(err).slice(0, 160));
      msg.retry();
    }
  }
}

async function markEventDelivery(
  env: Record<string, any> | undefined,
  orgId: string,
  eventId: string,
  status: "delivered" | "skipped" | "failed",
  errorText: string | null
): Promise<void> {
  if (!hasTenantDatabase(env)) {
    const rec = testEventStore.events.find((e) => e.org_id === orgId && e.event_id === eventId);
    if (rec) {
      rec.delivery_status = status;
      rec.delivery_attempts += 1;
      rec.last_error = errorText;
      if (status === "delivered") rec.delivered_at = new Date().toISOString();
    }
    return;
  }
  await runTenantTransaction(env, orgId, "events.mark_delivery", async (client) => {
    await client.query(
      `UPDATE inv_domain_events
       SET delivery_status = $3,
           delivery_attempts = delivery_attempts + 1,
           last_error = $4,
           delivered_at = CASE WHEN $3 = 'delivered' THEN NOW() ELSE delivered_at END
       WHERE org_id = $1 AND event_id = $2;`,
      [orgId, eventId, status, errorText]
    );
  });
}
