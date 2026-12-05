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
    console.log("Connected to Neon Postgres for Step 14 migration...");

    // Backward-compatible additions to the existing forced-RLS reports table
    // so Step 13 remains 100% compatible while Step 14 stores MCP Task metadata.
    await client.query(`
      ALTER TABLE reports
        ADD COLUMN IF NOT EXISTS report_months INT NOT NULL DEFAULT 12,
        ADD COLUMN IF NOT EXISTS progress_current INT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS progress_total INT NOT NULL DEFAULT 5,
        ADD COLUMN IF NOT EXISTS task_ttl_ms INT DEFAULT 86400000,
        ADD COLUMN IF NOT EXISTS elicitation_json JSONB,
        ADD COLUMN IF NOT EXISTS confirmed_by TEXT,
        ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS cancelled_by TEXT,
        ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
    `);
    console.log("reports table extended with Step 14 MCP Tasks columns.");

    console.log("Step 14 Neon migration complete!");
  } catch (err) {
    console.error("Step 14 migration failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
