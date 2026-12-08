import { Pool } from "pg";
import { withSpan } from "./observability.js";

/**
 * Single Tenant Database Boundary (`src/tenant-db.ts`).
 *
 * Architecture rule (enforced by `scripts/check-architecture.sh`):
 * - ONLY this module may import `pg` (`Pool`) and connect through Cloudflare Hyperdrive.
 * - ONLY this module may open a Neon Postgres transaction or call `set_config('app.tenant_id', ...)`.
 * - Every query executes inside an explicit transaction with forced RLS context set from the
 *   verified `orgId` (never from tool input) and wrapped in a `db.tenant_tx` trace span.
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
