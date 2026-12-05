import { Pool } from "@neondatabase/serverless";
import dotenv from "dotenv";
import path from "node:path";

dotenv.config({ path: path.join(process.cwd(), ".dev.vars") });

const rawUrl = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || "";
const connectionString = rawUrl.trim().replace(/^["']|["']$/g, "").replace("&channel_binding=require", "");

if (!connectionString) {
  console.error("No DIRECT_DATABASE_URL or DATABASE_URL found in .dev.vars");
  process.exit(1);
}

async function run() {
  const pool = new Pool({ connectionString });
  const client = await pool.connect();

  try {
    console.log("Connected to Neon Postgres for Step 16 migration...");

    // 1. Add backward-compatible status & cancellation columns to orders for confirmed cancel_order
    await client.query(`
      ALTER TABLE orders
        ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS cancelled_by TEXT,
        ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
    `);
    console.log("orders table extended with status/cancellation columns.");

    // 2. security_audit_logs table with forced RLS (never stores secrets or raw PII)
    await client.query(`
      CREATE TABLE IF NOT EXISTS security_audit_logs (
        audit_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        request_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        outcome TEXT NOT NULL,
        reason TEXT,
        metadata_json JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (audit_id, org_id)
      );
      CREATE INDEX IF NOT EXISTS idx_security_audit_logs_org_created
        ON security_audit_logs (org_id, created_at DESC);
      ALTER TABLE security_audit_logs ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON security_audit_logs;
      CREATE POLICY tenant_isolation_policy ON security_audit_logs
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE security_audit_logs FORCE ROW LEVEL SECURITY;
    `);
    console.log("security_audit_logs table and forced RLS policy ensured.");

    console.log("Step 16 Neon migration complete!");
  } catch (err) {
    console.error("Step 16 migration failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
