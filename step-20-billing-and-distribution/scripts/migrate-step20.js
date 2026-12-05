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
    console.log("Connected to Neon Postgres for Step 20 billing migration...");

    // 1. Public plan catalog (Free, Pro, Team)
    await client.query(`
      CREATE TABLE IF NOT EXISTS billing_plans (
        plan_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        monthly_price_cents INT NOT NULL,
        monthly_call_limit INT NOT NULL,
        monthly_report_limit INT NOT NULL,
        monthly_import_limit INT NOT NULL,
        max_import_rows INT NOT NULL,
        description TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      INSERT INTO billing_plans (
        plan_id, name, monthly_price_cents, monthly_call_limit,
        monthly_report_limit, monthly_import_limit, max_import_rows, description
      ) VALUES
        ('free', 'Free', 0, 50, 2, 1, 100, 'Starter tier for evaluation: 50 monthly calls, 2 sales reports, 1 CSV import (up to 100 rows).'),
        ('pro', 'Pro', 2900, 2000, 25, 20, 500, 'Growing distributor tier ($29/mo): 2,000 monthly calls, 25 sales reports, 20 CSV imports (up to 500 rows).'),
        ('team', 'Team', 9900, 15000, 200, 100, 500, 'Multi-rep commercial tier ($99/mo): 15,000 monthly calls, 200 sales reports, 100 CSV imports (up to 500 rows).')
      ON CONFLICT (plan_id) DO UPDATE SET
        name = EXCLUDED.name,
        monthly_price_cents = EXCLUDED.monthly_price_cents,
        monthly_call_limit = EXCLUDED.monthly_call_limit,
        monthly_report_limit = EXCLUDED.monthly_report_limit,
        monthly_import_limit = EXCLUDED.monthly_import_limit,
        max_import_rows = EXCLUDED.max_import_rows,
        description = EXCLUDED.description,
        updated_at = NOW();
    `);
    console.log("billing_plans seeded (free, pro, team).");

    // 2. Per-company subscriptions with forced RLS
    await client.query(`
      CREATE TABLE IF NOT EXISTS company_subscriptions (
        org_id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES billing_plans(plan_id),
        status TEXT NOT NULL DEFAULT 'active',
        stripe_customer_id TEXT,
        stripe_subscription_id TEXT,
        last_event_created BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_company_subscriptions_stripe_sub
        ON company_subscriptions (stripe_subscription_id)
        WHERE stripe_subscription_id IS NOT NULL;
      ALTER TABLE company_subscriptions ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON company_subscriptions;
      CREATE POLICY tenant_isolation_policy ON company_subscriptions
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE company_subscriptions FORCE ROW LEVEL SECURITY;
    `);
    console.log("company_subscriptions table and forced RLS ensured.");

    // Seed initial company plans under tenant context (idempotent)
    for (const seed of [
      { orgId: "org_acme", planId: "free" },
      { orgId: "org_enterprise", planId: "team" },
    ]) {
      await client.query("BEGIN;");
      await client.query("SELECT set_config('app.tenant_id', $1, true);", [seed.orgId]);
      await client.query(
        `INSERT INTO company_subscriptions (org_id, plan_id, status, last_event_created)
         VALUES ($1, $2, 'active', 0)
         ON CONFLICT (org_id) DO NOTHING;`,
        [seed.orgId, seed.planId]
      );
      await client.query("COMMIT;");
    }
    console.log("Seeded default plans for org_acme (free) and org_enterprise (team).");

    // 3. Server-recorded Stripe Checkout sessions with forced RLS
    await client.query(`
      CREATE TABLE IF NOT EXISTS billing_checkout_sessions (
        session_id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        target_plan_id TEXT NOT NULL REFERENCES billing_plans(plan_id),
        checkout_url TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_billing_checkout_sessions_org
        ON billing_checkout_sessions (org_id, created_at DESC);
      ALTER TABLE billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON billing_checkout_sessions;
      CREATE POLICY tenant_isolation_policy ON billing_checkout_sessions
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE billing_checkout_sessions FORCE ROW LEVEL SECURITY;
    `);
    console.log("billing_checkout_sessions table and forced RLS ensured.");

    // 4. Stripe webhook event deduplication table (exact-once event processing)
    await client.query(`
      CREATE TABLE IF NOT EXISTS stripe_webhook_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        event_created BIGINT NOT NULL,
        org_id TEXT,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    console.log("stripe_webhook_events deduplication table ensured.");

    // 5. Narrow SECURITY DEFINER lookup functions for unauthenticated Stripe webhooks.
    // Returns ONLY the company org_id (and server-recorded target_plan_id) for a known
    // Stripe session or subscription ID so forced RLS stays intact everywhere else.
    await client.query(`
      CREATE OR REPLACE FUNCTION lookup_checkout_session_binding(p_session_id TEXT)
      RETURNS TABLE(org_id TEXT, target_plan_id TEXT)
      LANGUAGE sql
      SECURITY DEFINER
      SET search_path = public
      AS $$
        SELECT b.org_id, b.target_plan_id
        FROM public.billing_checkout_sessions b
        WHERE b.session_id = p_session_id
        LIMIT 1;
      $$;

      CREATE OR REPLACE FUNCTION lookup_org_for_subscription(p_subscription_id TEXT)
      RETURNS TEXT
      LANGUAGE sql
      SECURITY DEFINER
      SET search_path = public
      AS $$
        SELECT c.org_id
        FROM public.company_subscriptions c
        WHERE c.stripe_subscription_id = p_subscription_id
        LIMIT 1;
      $$;

      GRANT EXECUTE ON FUNCTION lookup_checkout_session_binding(TEXT) TO PUBLIC;
      GRANT EXECUTE ON FUNCTION lookup_org_for_subscription(TEXT) TO PUBLIC;
    `);
    console.log("Narrow webhook lookup functions ensured.");

    // Grant permissions on new tables to non-owner connector roles if present
    await client.query(`
      GRANT SELECT ON billing_plans TO PUBLIC;
      GRANT SELECT, INSERT, UPDATE ON company_subscriptions TO PUBLIC;
      GRANT SELECT, INSERT, UPDATE ON billing_checkout_sessions TO PUBLIC;
      GRANT SELECT, INSERT ON stripe_webhook_events TO PUBLIC;
    `);

    console.log("Step 20 Neon billing migration complete!");
  } catch (err) {
    try {
      await client.query("ROLLBACK;");
    } catch {}
    console.error("Step 20 migration failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
