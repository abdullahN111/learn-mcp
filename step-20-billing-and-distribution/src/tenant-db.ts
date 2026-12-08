import { Pool } from "pg";
import { withSpan } from "./observability.js";

/**
 * Single Tenant Database Boundary (`src/tenant-db.ts`).
 *
 * Architecture rule (enforced by `scripts/check-architecture.sh`):
 * - ONLY this module may import `pg` (`Pool`) and connect through Cloudflare Hyperdrive.
 * - ONLY this module may open a Neon Postgres transaction or call `set_config('app.tenant_id', ...)`.
 * - Every business query executes inside an explicit transaction with forced RLS context set from
 *   the verified `orgId` (never from tool input) and wrapped in a `db.tenant_tx` trace span.
 * - For unauthenticated Stripe webhooks, ONLY two narrow lookup functions (`lookup_checkout_session_binding`
 *   and `lookup_org_for_subscription`) and exact-once `stripe_webhook_events` deduplication run outside
 *   a tenant context; every subsequent plan update runs inside `runTenantTransaction(env, orgId, ...)`.
 */
export interface TenantSqlClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

function resolveConnectionString(env: Record<string, any> | undefined): string | undefined {
  if (env?.HYPERDRIVE?.connectionString) {
    return String(env.HYPERDRIVE.connectionString);
  }
  if (process.env.VITEST) {
    const raw = env?.DATABASE_URL || process.env.DATABASE_URL;
    if (raw && typeof raw === "string") {
      return raw.trim().replace(/^["']|["']$/g, "").replace("&channel_binding=require", "");
    }
  }
  return undefined;
}

export function hasTenantDatabase(env: Record<string, any> | undefined): boolean {
  return Boolean(resolveConnectionString(env));
}

export async function runTenantTransaction<T>(
  env: Record<string, any> | undefined,
  orgId: string,
  operation: string,
  fn: (client: TenantSqlClient) => Promise<T>
): Promise<T> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) {
    throw new Error("DATABASE_URL not configured");
  }
  if (!orgId || typeof orgId !== "string") {
    throw new Error("Missing verified orgId for tenant database transaction");
  }

  return withSpan(
    "db.tenant_tx",
    {
      orgId,
      env,
      attributes: {
        db_system: "postgresql",
        db_provider: "neon",
        db_operation: operation,
      },
    },
    async () => {
      const pool = new Pool({ connectionString, max: 1 });
      const client = await pool.connect();
      try {
        await client.query("BEGIN;");
        await client.query("SELECT set_config('app.tenant_id', $1, true);", [orgId]);
        const result = await fn(client);
        await client.query("COMMIT;");
        return result;
      } catch (err) {
        try {
          await client.query("ROLLBACK;");
        } catch {}
        throw err;
      } finally {
        client.release();
        await pool.end();
      }
    }
  );
}

/**
 * Narrow webhook lookup: returns ONLY `(org_id, target_plan_id)` recorded by our server
 * when the Stripe Checkout session was created. Never reads customer data or trusts metadata.
 */
export async function lookupCheckoutSessionBindingDb(
  env: Record<string, any> | undefined,
  sessionId: string
): Promise<{ org_id: string; target_plan_id: string } | null> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) return null;

  return withSpan(
    "db.webhook_lookup",
    { env, attributes: { db_operation: "lookup_checkout_session_binding" } },
    async () => {
      const pool = new Pool({ connectionString, max: 1 });
      const client = await pool.connect();
      try {
        const res = await client.query(
          "SELECT org_id, target_plan_id FROM lookup_checkout_session_binding($1);",
          [sessionId]
        );
        if (res.rows.length === 0) return null;
        return {
          org_id: String(res.rows[0].org_id),
          target_plan_id: String(res.rows[0].target_plan_id),
        };
      } finally {
        client.release();
        await pool.end();
      }
    }
  );
}

/**
 * Narrow webhook lookup: returns ONLY `org_id` for a known Stripe subscription ID.
 */
export async function lookupOrgForSubscriptionDb(
  env: Record<string, any> | undefined,
  subscriptionId: string
): Promise<string | null> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) return null;

  return withSpan(
    "db.webhook_lookup",
    { env, attributes: { db_operation: "lookup_org_for_subscription" } },
    async () => {
      const pool = new Pool({ connectionString, max: 1 });
      const client = await pool.connect();
      try {
        const res = await client.query(
          "SELECT lookup_org_for_subscription($1) AS org_id;",
          [subscriptionId]
        );
        const val = res.rows[0]?.org_id;
        return val ? String(val) : null;
      } finally {
        client.release();
        await pool.end();
      }
    }
  );
}

/**
 * Exact-once Stripe webhook event claim (`ON CONFLICT DO NOTHING`).
 * Returns `true` if this event_id is new and claimed, `false` if already processed.
 */
export async function claimStripeWebhookEventDb(
  env: Record<string, any> | undefined,
  eventId: string,
  eventType: string,
  eventCreated: number,
  orgId: string | null
): Promise<boolean> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) return true;

  return withSpan(
    "db.webhook_dedupe",
    { env, orgId: orgId ?? undefined, attributes: { db_operation: "claim_stripe_event" } },
    async () => {
      const pool = new Pool({ connectionString, max: 1 });
      const client = await pool.connect();
      try {
        const res = await client.query(
          `INSERT INTO stripe_webhook_events (event_id, event_type, event_created, org_id, processed_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id;`,
          [eventId, eventType, eventCreated, orgId]
        );
        return res.rows.length > 0;
      } finally {
        client.release();
        await pool.end();
      }
    }
  );
}
