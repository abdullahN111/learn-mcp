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

const DEFAULT_PLAYBOOKS = [
  {
    orgId: "org_acme",
    monthlyRevenueTarget: 5000.0,
    targetNotes: "Focus on mid-market hardware bundles and Q1 repeat-customer reorder velocity.",
    productTerms: "Standard net-30 terms; 30-day unopened return window; discounts above 10% require manager sign-off.",
    signoffSteps: "1. Sales rep drafts monthly review. 2. Regional Sales Manager reviews anomalies. 3. Finance approves monthly close.",
    updatedBy: "seed",
  },
  {
    orgId: "org_enterprise",
    monthlyRevenueTarget: 25000.0,
    targetNotes: "Prioritize multi-site enterprise contracts, volume renewals, and SLA retention.",
    productTerms: "Net-60 enterprise invoicing; tiered volume pricing; dedicated onboarding included on orders over $2,500.",
    signoffSteps: "1. Account Director prepares executive summary. 2. VP of Sales validates forecast. 3. CFO signs off on revenue recognition.",
    updatedBy: "seed",
  },
];

async function run() {
  const pool = new Pool({ connectionString });
  const client = await pool.connect();

  try {
    console.log("Connected to Neon Postgres for Step 10 migration...");

    await client.query(`
      CREATE TABLE IF NOT EXISTS company_playbooks (
        org_id TEXT PRIMARY KEY,
        monthly_revenue_target NUMERIC(12, 2) NOT NULL DEFAULT 10000.00,
        target_notes TEXT NOT NULL DEFAULT '',
        product_terms TEXT NOT NULL DEFAULT '',
        signoff_steps TEXT NOT NULL DEFAULT '',
        updated_by TEXT NOT NULL DEFAULT 'system',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON company_playbooks;
      CREATE POLICY tenant_isolation_policy ON company_playbooks
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
    `);
    console.log("company_playbooks table and forced RLS policy ensured.");

    for (const pb of DEFAULT_PLAYBOOKS) {
      await client.query("BEGIN;");
      await client.query("SELECT set_config('app.tenant_id', $1, true);", [pb.orgId]);
      await client.query(
        `INSERT INTO company_playbooks (
           org_id, monthly_revenue_target, target_notes, product_terms, signoff_steps, updated_by, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (org_id) DO NOTHING;`,
        [
          pb.orgId,
          pb.monthlyRevenueTarget,
          pb.targetNotes,
          pb.productTerms,
          pb.signoffSteps,
          pb.updatedBy,
        ]
      );
      await client.query("COMMIT;");
      console.log(`Ensured default playbook for ${pb.orgId}`);
    }

    console.log("Step 10 Neon migration complete!");
  } catch (err) {
    try {
      await client.query("ROLLBACK;");
    } catch {}
    console.error("Step 10 migration failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
