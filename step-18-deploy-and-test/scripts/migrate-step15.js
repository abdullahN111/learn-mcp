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
    console.log("Connected to Neon Postgres for Step 15 migration...");

    // Transactional outbox table for domain events (order.created, sales.threshold_reached)
    // Keyed by (event_id, org_id) with forced RLS so no company can ever read another's events.
    await client.query(`
      CREATE TABLE IF NOT EXISTS event_outbox (
        event_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        delivery_attempts INT NOT NULL DEFAULT 0,
        published_at TIMESTAMPTZ,
        delivered_at TIMESTAMPTZ,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (event_id, org_id)
      );
      CREATE INDEX IF NOT EXISTS idx_event_outbox_org_created
        ON event_outbox (org_id, created_at DESC);
      ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON event_outbox;
      CREATE POLICY tenant_isolation_policy ON event_outbox
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
    `);
    console.log("event_outbox table and forced RLS policy ensured.");

    console.log("Step 15 Neon migration complete!");
  } catch (err) {
    console.error("Step 15 migration failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
