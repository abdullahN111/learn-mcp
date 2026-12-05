import { Pool } from "@neondatabase/serverless";
import dotenv from "dotenv";
import path from "node:path";

dotenv.config({ path: path.join(process.cwd(), ".dev.vars") });

const rawUrl = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || "";
const connectionString = rawUrl.replace("&channel_binding=require", "");

if (!connectionString) {
  console.error("No DIRECT_DATABASE_URL or DATABASE_URL found in .dev.vars");
  process.exit(1);
}

async function run() {
  const pool = new Pool({ connectionString });
  const client = await pool.connect();

  try {
    console.log("Connected to Neon Postgres for Step 12 migration...");

    // 1. imports table: tracks bulk CSV import jobs per company and user with forced RLS
    await client.query(`
      CREATE TABLE IF NOT EXISTS imports (
        import_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        total_rows INT NOT NULL DEFAULT 0,
        rows_done INT NOT NULL DEFAULT 0,
        rows_failed INT NOT NULL DEFAULT 0,
        status_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (import_id, org_id)
      );
      ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON imports;
      CREATE POLICY tenant_isolation_policy ON imports
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE imports FORCE ROW LEVEL SECURITY;
    `);
    console.log("imports table and forced RLS policy ensured.");

    // 2. import_rows table: per-row idempotency ledger keyed by (import_id, org_id, row_number)
    await client.query(`
      CREATE TABLE IF NOT EXISTS import_rows (
        import_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        row_number INT NOT NULL,
        status TEXT NOT NULL,
        order_id TEXT,
        error_reason TEXT,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (import_id, org_id, row_number),
        FOREIGN KEY (import_id, org_id) REFERENCES imports(import_id, org_id) ON DELETE CASCADE
      );
      ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON import_rows;
      CREATE POLICY tenant_isolation_policy ON import_rows
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
    `);
    console.log("import_rows table and forced RLS policy ensured.");

    console.log("Step 12 Neon migration complete!");
  } catch (err) {
    console.error("Step 12 migration failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
