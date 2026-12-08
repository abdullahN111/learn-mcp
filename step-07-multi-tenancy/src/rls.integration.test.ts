import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

function getAppDbUrl(): string | null {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL.trim();
  for (const rel of [".dev.vars", "../step-21-capstone-mcp-app/.dev.vars"]) {
    const p = path.resolve(process.cwd(), rel);
    if (fs.existsSync(p)) {
      const m = fs.readFileSync(p, "utf8").match(/^DATABASE_URL=(.+)$/m);
      if (m) return m[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  return null;
}

const dbUrl = getAppDbUrl();

describe.skipIf(!dbUrl)("Step 07 Real Postgres Forced-RLS Integration Test", () => {
  it("enforces app.tenant_id isolation with NOBYPASSRLS role on real Neon Postgres", async () => {
    const pool = new Pool({ connectionString: dbUrl!, max: 1 });
    const client = await pool.connect();
    try {
      const roleCheck = await client.query<{ current_user: string; rolbypassrls: boolean }>(
        "SELECT current_user, rolbypassrls FROM pg_roles WHERE rolname = current_user"
      );
      expect(roleCheck.rows[0].rolbypassrls).toBe(false);

      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', 'org_acme', true)");
      const res = await client.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders");
      await client.query("COMMIT");

      expect(res.rows.length).toBeGreaterThan(0);
      expect(res.rows.every((r) => r.org_id === "org_acme")).toBe(true);
    } finally {
      client.release();
      await pool.end();
    }
  });
});
