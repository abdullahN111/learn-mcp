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
    console.log("Connected to Neon Postgres for Step 13 migration...");

    // reports table: durable sales reports owned by (org_id, user_id) with forced RLS
    await client.query(`
      CREATE TABLE IF NOT EXISTS reports (
        report_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        report_year INT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        current_step TEXT NOT NULL DEFAULT 'queued',
        order_count INT NOT NULL DEFAULT 0,
        total_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0,
        summary_json JSONB,
        error_message TEXT,
        refusal_reason TEXT,
        approved_by TEXT,
        approved_at TIMESTAMPTZ,
        published_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (report_id, org_id)
      );
      CREATE INDEX IF NOT EXISTS idx_reports_org_created
        ON reports (org_id, created_at DESC);
      ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON reports;
      CREATE POLICY tenant_isolation_policy ON reports
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE reports FORCE ROW LEVEL SECURITY;
    `);
    console.log("reports table and forced RLS policy ensured.");

    console.log("Step 13 Neon migration complete!");
  } catch (err) {
    console.error("Step 13 migration failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
