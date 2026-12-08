import { Pool } from "pg";
import { withSpan } from "./observability.js";

/**
 * Single Tenant Database Boundary (`src/tenant-db.ts`) — Cloudflare Hyperdrive + `pg`.
 *
 * Architecture rules (enforced by `scripts/check-architecture.sh`):
 * - ONLY this module may import `pg` (node-postgres).
 * - ONLY this module may open a Postgres transaction or call `set_config('app.tenant_id', ...)`.
 * - In Cloudflare Workers, connections go strictly through `env.HYPERDRIVE.connectionString`
 *   (with Hyperdrive query caching disabled so one company's cached rows never reach another).
 *   Workers hold NO `DATABASE_URL` secret.
 * - In local Node integration tests (`src/rls.integration.test.ts`), `env.DATABASE_URL` or
 *   `process.env.DATABASE_URL` from git-ignored `.dev.vars` may be used to test real Postgres RLS.
 * - Fails CLOSED if neither Hyperdrive nor a test Postgres connection is configured
 *   (unless a unit test explicitly sets `env.__TEST_IN_MEMORY_DB = true`).
 */
export interface TenantSqlClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

function resolveConnectionString(env: Record<string, any> | undefined): string | undefined {
  // Prefer Cloudflare Hyperdrive binding in production / staging Workers
  const hd = env?.HYPERDRIVE?.connectionString;
  if (typeof hd === "string" && hd.trim().length > 0) {
    return hd.trim();
  }
  // Local Node integration tests only (never set as a Worker secret)
  const raw = env?.DATABASE_URL || process.env.DATABASE_URL;
  if (!raw || typeof raw !== "string") return undefined;
  return raw.trim().replace(/^["']|["']$/g, "").replace("&channel_binding=require", "");
}

export function isExplicitUnitTestMemoryMode(env: Record<string, any> | undefined): boolean {
  return env?.__TEST_IN_MEMORY_DB === true;
}

export function hasTenantDatabase(env: Record<string, any> | undefined): boolean {
  return Boolean(resolveConnectionString(env));
}

export function useInMemoryStore(env: Record<string, any> | undefined): boolean {
  return !hasTenantDatabase(env) && isExplicitUnitTestMemoryMode(env);
}

export function hasHyperdriveBinding(env: Record<string, any> | undefined): boolean {
  return Boolean(env?.HYPERDRIVE?.connectionString);
}

export async function runTenantTransaction<T>(
  env: Record<string, any> | undefined,
  orgId: string,
  operation: string,
  fn: (client: TenantSqlClient) => Promise<T>
): Promise<T> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) {
    throw new Error("Database not configured (missing HYPERDRIVE binding). Failing closed.");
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
        db_provider: env?.HYPERDRIVE ? "neon-hyperdrive" : "neon-pg",
        db_operation: operation,
      },
    },
    async () => {
      const pool = new Pool({ connectionString, max: 5 });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true);", [orgId]);
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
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
 * Narrow webhook lookup: resolves the server-recorded (org_id, target_plan_id)
 * for a Stripe Checkout session ID via SECURITY DEFINER function.
 */
export async function lookupCheckoutSessionBindingDb(
  env: Record<string, any> | undefined,
  sessionId: string
): Promise<{ org_id: string; target_plan_id: string } | null> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) throw new Error("Database not configured (missing HYPERDRIVE binding).");
  const pool = new Pool({ connectionString, max: 2 });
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

export async function lookupOrgForSubscriptionDb(
  env: Record<string, any> | undefined,
  stripeSubscriptionId: string | null,
  stripeCustomerId: string | null
): Promise<string | null> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) throw new Error("Database not configured (missing HYPERDRIVE binding).");
  const pool = new Pool({ connectionString, max: 2 });
  const client = await pool.connect();
  try {
    const res = await client.query(
      "SELECT org_id FROM lookup_org_for_subscription($1, $2);",
      [stripeSubscriptionId, stripeCustomerId]
    );
    if (res.rows.length === 0) return null;
    return String(res.rows[0].org_id);
  } finally {
    client.release();
    await pool.end();
  }
}

export async function claimStripeWebhookEventDb(
  env: Record<string, any> | undefined,
  eventId: string,
  eventType: string,
  eventCreated: number,
  orgId: string | null
): Promise<boolean> {
  const connectionString = resolveConnectionString(env);
  if (!connectionString) throw new Error("Database not configured (missing HYPERDRIVE binding).");
  const pool = new Pool({ connectionString, max: 2 });
  const client = await pool.connect();
  try {
    const res = await client.query(
      `INSERT INTO stripe_webhook_events (event_id, event_type, event_created, org_id)
       VALUES ($1, $2, $3, $4)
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
