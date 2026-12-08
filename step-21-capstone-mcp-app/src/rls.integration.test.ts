/**
 * Real Neon Postgres Forced Row-Level Security Integration Tests (Step 21 Capstone)
 *
 * Connects to the REAL Neon Postgres database via `pg` using `DATABASE_URL` (non-BYPASSRLS
 * `app_user` role) from local `.dev.vars` or environment. Exercises actual Postgres
 * `ENABLE/FORCE ROW LEVEL SECURITY` policies — zero in-memory mocks!
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runTenantTransaction } from "./tenant-db.js";
import {
  listInventoryForOrg,
  listSuppliersForOrg,
  searchSupplierTermsForOrg,
} from "./inventory-data.js";

function loadLocalDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const varsPath = path.resolve(process.cwd(), ".dev.vars");
  if (!fs.existsSync(varsPath)) return undefined;
  for (const line of fs.readFileSync(varsPath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("DATABASE_URL=")) {
      return t.slice("DATABASE_URL=".length).trim().replace(/^["']|["']$/g, "");
    }
  }
  return undefined;
}

const realDbUrl = loadLocalDatabaseUrl();
const describeRealPg = realDbUrl ? describe : describe.skip;

describeRealPg("Real Neon Postgres Forced Row-Level Security (Integration)", () => {
  const realEnv = { DATABASE_URL: realDbUrl };

  it("1. Real Neon RLS isolates inv_products & inv_stock_movements between org_acme and org_enterprise", async () => {
    const acmeItems = await listInventoryForOrg(realEnv, "org_acme");
    const entItems = await listInventoryForOrg(realEnv, "org_enterprise");

    expect(acmeItems.length).toBeGreaterThanOrEqual(5);
    expect(acmeItems.every((r) => r.org_id === "org_acme")).toBe(true);
    expect(acmeItems.some((r) => r.sku === "SKU-SCAN-100")).toBe(true);
    expect(acmeItems.some((r) => r.sku === "ENT-SENS-900")).toBe(false);

    expect(entItems.length).toBeGreaterThanOrEqual(2);
    expect(entItems.every((r) => r.org_id === "org_enterprise")).toBe(true);
    expect(entItems.some((r) => r.sku === "ENT-SENS-900")).toBe(true);
    expect(entItems.some((r) => r.sku === "SKU-SCAN-100")).toBe(false);
  }, 20000);

  it("2. Real Neon RLS blocks SQL queries that try to read another company's rows even without a WHERE clause", async () => {
    // Even with NO WHERE org_id filter, Postgres forced RLS returns ONLY org_acme rows!
    const acmeOnly = await runTenantTransaction(realEnv, "org_acme", "rls.test.unfiltered_select", async (client) => {
      const res = await client.query("SELECT org_id, sku FROM inv_products;");
      return res.rows;
    });
    expect(acmeOnly.length).toBeGreaterThan(0);
    expect(acmeOnly.every((r) => r.org_id === "org_acme")).toBe(true);

    // Attempting to INSERT a row for org_enterprise while app.tenant_id = 'org_acme' is REJECTED by WITH CHECK!
    await expect(
      runTenantTransaction(realEnv, "org_acme", "rls.test.cross_tenant_insert", async (client) => {
        await client.query(
          `INSERT INTO inv_suppliers (org_id, supplier_id, name, contact_email)
           VALUES ('org_enterprise', 'sup_rls_attack', 'Attacker', 'bad@example.com');`
        );
      })
    ).rejects.toThrow(/row-level security policy/i);
  }, 20000);

  it("3. Real Neon RLS isolates inv_suppliers and inv_knowledge_passages (cross-tenant search abstains)", async () => {
    const acmeSuppliers = await listSuppliersForOrg(realEnv, "org_acme");
    expect(acmeSuppliers.every((s) => s.org_id === "org_acme")).toBe(true);

    const crossSearch = await searchSupplierTermsForOrg(realEnv, "org_acme", "Nordic Cold-Chain cryogenic courier SLA");
    expect(crossSearch.abstained).toBe(true);
    expect(crossSearch.citations).toHaveLength(0);

    const entSearch = await searchSupplierTermsForOrg(realEnv, "org_enterprise", "Nordic Cold-Chain cryogenic courier SLA");
    expect(entSearch.abstained).toBe(false);
    expect(entSearch.citations[0].doc_title).toContain("Nordic Cold-Chain");
  }, 20000);
});
