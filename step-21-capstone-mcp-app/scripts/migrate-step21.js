#!/usr/bin/env node
/**
 * Step 21 Capstone Migration — Stockroom Inventory & Purchasing (3NF + Forced Neon RLS)
 *
 * Uses DIRECT_DATABASE_URL from local git-ignored .dev.vars (owner DDL role only;
 * NEVER uploaded to Cloudflare Workers). Safe to re-run (idempotent).
 */
import fs from "node:fs";
import path from "node:path";
import { Pool } from "@neondatabase/serverless";

function loadDevVars() {
  const varsPath = path.resolve(process.cwd(), ".dev.vars");
  if (!fs.existsSync(varsPath)) return;
  for (const line of fs.readFileSync(varsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = val;
  }
}

loadDevVars();

const connStr = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
if (!connStr) {
  console.error("Missing DIRECT_DATABASE_URL (or DATABASE_URL) in .dev.vars");
  process.exit(1);
}

const pool = new Pool({ connectionString: connStr });

const DDL = `
-- 1. Suppliers (3NF: supplier attributes depend only on (org_id, supplier_id))
CREATE TABLE IF NOT EXISTS inv_suppliers (
  org_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  name TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  lead_time_days INTEGER NOT NULL DEFAULT 7,
  payment_terms TEXT NOT NULL DEFAULT 'Net 30',
  return_policy_summary TEXT NOT NULL DEFAULT '30-day unopened return',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, supplier_id)
);

-- 2. Products (3NF: no redundant on_hand column; on_hand is derived from inv_stock_movements)
CREATE TABLE IF NOT EXISTS inv_products (
  org_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  unit_cost NUMERIC(12,2) NOT NULL,
  unit_price NUMERIC(12,2) NOT NULL,
  reorder_point INTEGER NOT NULL DEFAULT 10,
  reorder_qty INTEGER NOT NULL DEFAULT 25,
  warehouse_bin TEXT NOT NULL DEFAULT 'A-01',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES inv_suppliers(org_id, supplier_id)
);

-- 3. Immutable Stock Movements Ledger (3NF source of truth for on_hand quantity)
CREATE TABLE IF NOT EXISTS inv_stock_movements (
  org_id TEXT NOT NULL,
  movement_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('initial','receipt','sale','adjustment','damage')),
  quantity_delta INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  reference_id TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, sku) REFERENCES inv_products(org_id, sku)
);
CREATE INDEX IF NOT EXISTS idx_inv_movements_org_sku ON inv_stock_movements (org_id, sku, created_at DESC);

-- 4. Purchase Orders (header)
CREATE TABLE IF NOT EXISTS inv_purchase_orders (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('draft','pending_approval','approved','sent','received','cancelled','refused')),
  total_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  cancelled_by TEXT,
  cancelled_at TIMESTAMPTZ,
  refusal_reason TEXT,
  workflow_step TEXT NOT NULL DEFAULT 'pending_approval',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES inv_suppliers(org_id, supplier_id)
);
CREATE INDEX IF NOT EXISTS idx_inv_po_org_status ON inv_purchase_orders (org_id, status, created_at DESC);

-- 5. Purchase Order Line Items (3NF: line quantities & agreed unit cost per PO + SKU)
CREATE TABLE IF NOT EXISTS inv_po_lines (
  org_id TEXT NOT NULL,
  line_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, line_id),
  FOREIGN KEY (org_id, po_id) REFERENCES inv_purchase_orders(org_id, po_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, sku) REFERENCES inv_products(org_id, sku)
);

-- 6. Supplier Terms, Return Rules & Product Spec Passages (semantic search + citations)
CREATE TABLE IF NOT EXISTS inv_knowledge_passages (
  org_id TEXT NOT NULL,
  passage_id TEXT NOT NULL,
  doc_title TEXT NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('supplier_terms','return_rule','product_spec')),
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, passage_id)
);

-- 7. Per-Company Reorder Playbooks (Skills over MCP private company know-how)
CREATE TABLE IF NOT EXISTS inv_company_playbooks (
  org_id TEXT PRIMARY KEY,
  auto_approve_limit_usd NUMERIC(12,2) NOT NULL DEFAULT 1000,
  safety_stock_days INTEGER NOT NULL DEFAULT 14,
  preferred_order_day TEXT NOT NULL DEFAULT 'Tuesday',
  reorder_rules TEXT NOT NULL,
  approver_escalation TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'seed',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Security Audit Logs
CREATE TABLE IF NOT EXISTS inv_audit_logs (
  org_id TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  request_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  metadata_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, audit_id)
);
CREATE INDEX IF NOT EXISTS idx_inv_audit_org_created ON inv_audit_logs (org_id, created_at DESC);

-- 9. Bulk CSV Import Jobs & Row Results (Queues)
CREATE TABLE IF NOT EXISTS inv_import_jobs (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  total_rows INTEGER NOT NULL DEFAULT 0,
  processed_rows INTEGER NOT NULL DEFAULT 0,
  succeeded_rows INTEGER NOT NULL DEFAULT 0,
  failed_rows INTEGER NOT NULL DEFAULT 0,
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS inv_import_rows (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL,
  sku TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  error_message TEXT,
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES inv_import_jobs(org_id, import_id) ON DELETE CASCADE
);

-- 10. Domain Events Outbox (stock.low, po.approved, delivery.received)
CREATE TABLE IF NOT EXISTS inv_domain_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'pending',
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_inv_events_org_created ON inv_domain_events (org_id, created_at DESC);
`;

const RLS_TABLES = [
  "inv_suppliers",
  "inv_products",
  "inv_stock_movements",
  "inv_purchase_orders",
  "inv_po_lines",
  "inv_knowledge_passages",
  "inv_company_playbooks",
  "inv_audit_logs",
  "inv_import_jobs",
  "inv_import_rows",
  "inv_domain_events",
];

async function run() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(DDL);

    for (const tbl of RLS_TABLES) {
      await client.query(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY;`);
      await client.query(`ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY;`);
      await client.query(`DROP POLICY IF EXISTS tenant_isolation_${tbl} ON ${tbl};`);
      await client.query(`
        CREATE POLICY tenant_isolation_${tbl} ON ${tbl}
          USING (org_id = current_setting('app.tenant_id', true))
          WITH CHECK (org_id = current_setting('app.tenant_id', true));
      `);
      // Ensure non-owner app role (if present) has CRUD privileges
      await client.query(`
        DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
            GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${tbl} TO app_user;
          END IF;
        END $$;
      `);
    }

    // Seed Acme Distribution (org_acme)
    await client.query(`SELECT set_config('app.tenant_id', 'org_acme', true);`);
    await client.query(`
      INSERT INTO inv_suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms, return_policy_summary) VALUES
        ('org_acme', 'sup_acme_pacific', 'Pacific Hardware Wholesale', 'orders@pacifichw.example.com', 5, 'Net 30', 'Damaged shipments credited within 14 days with photo proof; unopened stock 30 days.'),
        ('org_acme', 'sup_acme_midwest', 'Midwest Packaging & Labels', 'supply@midwestpack.example.com', 3, 'Net 15', '100% replacement for defective adhesive rolls within 45 days; 10% restocking fee on over-orders.'),
        ('org_acme', 'sup_acme_apex', 'Apex Barcode & POS Gear', 'channel@apexpos.example.com', 10, 'Net 45', '1-year advance swap warranty on scanners and thermal printers; RMA required within 7 days.')
      ON CONFLICT (org_id, supplier_id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_products (org_id, sku, supplier_id, name, category, unit_cost, unit_price, reorder_point, reorder_qty, warehouse_bin, notes) VALUES
        ('org_acme', 'SKU-SCAN-100', 'sup_acme_apex', 'Rugged 2D Wireless Barcode Scanner', 'Electronics', 88.00, 149.00, 12, 20, 'A-01', 'Drop-rated 2m IP65 warehouse scanner with USB-C cradle.'),
        ('org_acme', 'SKU-PRNT-200', 'sup_acme_apex', 'Direct Thermal 4x6 Shipping Label Printer', 'Electronics', 142.00, 229.00, 6, 10, 'A-02', 'High-speed 150mm/s printer compatible with standard 4x6 fanfold labels.'),
        ('org_acme', 'SKU-LBL-4X6', 'sup_acme_midwest', '4x6 Thermal Shipping Labels (Roll of 500)', 'Packaging', 6.50, 14.00, 40, 100, 'B-11', 'Permanent cold-temp adhesive; fits Direct Thermal 4x6 printers.'),
        ('org_acme', 'SKU-BOX-12X9', 'sup_acme_midwest', 'Heavy-Duty Corrugated Mailer 12x9x4 (Bundle 25)', 'Packaging', 18.00, 34.00, 20, 50, 'B-14', '32-ECT crush-resistant boxes for fragile hardware.'),
        ('org_acme', 'SKU-GLV-NIT', 'sup_acme_pacific', 'Cut-Resistant Warehouse Gloves (12-Pack)', 'Safety', 24.00, 45.00, 15, 30, 'C-03', 'ANSI A4 grip gloves for pallet handling.')
      ON CONFLICT (org_id, sku) DO NOTHING;
    `);
    // Ledger entries: SKU-SCAN-100 on_hand=7 (LOW! <=12), SKU-LBL-4X6 on_hand=22 (LOW! <=40), others healthy
    await client.query(`
      INSERT INTO inv_stock_movements (org_id, movement_id, sku, movement_type, quantity_delta, reason, reference_id, created_by) VALUES
        ('org_acme', 'mov_acme_1', 'SKU-SCAN-100', 'initial', 15, 'Opening Q4 physical count', NULL, 'seed'),
        ('org_acme', 'mov_acme_2', 'SKU-SCAN-100', 'sale', -8, 'Fulfilled retail distributor orders', 'ord_q4_101', 'seed'),
        ('org_acme', 'mov_acme_3', 'SKU-PRNT-200', 'initial', 14, 'Opening Q4 physical count', NULL, 'seed'),
        ('org_acme', 'mov_acme_4', 'SKU-LBL-4X6', 'initial', 80, 'Opening Q4 physical count', NULL, 'seed'),
        ('org_acme', 'mov_acme_5', 'SKU-LBL-4X6', 'sale', -58, 'Peak November shipping consumption', 'ord_q4_102', 'seed'),
        ('org_acme', 'mov_acme_6', 'SKU-BOX-12X9', 'initial', 42, 'Opening Q4 physical count', NULL, 'seed'),
        ('org_acme', 'mov_acme_7', 'SKU-GLV-NIT', 'initial', 28, 'Opening Q4 physical count', NULL, 'seed')
      ON CONFLICT (org_id, movement_id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_purchase_orders (org_id, po_id, supplier_id, status, total_cost, notes, requested_by, workflow_step) VALUES
        ('org_acme', 'po_acme_seed_01', 'sup_acme_midwest', 'pending_approval', 650.00, 'Urgent label restock ahead of winter peak', 'user_bob', 'pending_approval')
      ON CONFLICT (org_id, po_id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_po_lines (org_id, line_id, po_id, sku, quantity, unit_cost) VALUES
        ('org_acme', 'pol_acme_1', 'po_acme_seed_01', 'SKU-LBL-4X6', 100, 6.50)
      ON CONFLICT (org_id, line_id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_knowledge_passages (org_id, passage_id, doc_title, doc_type, line_start, line_end, content) VALUES
        ('org_acme', 'pass_acme_1', 'Pacific Hardware Supplier Agreement', 'return_rule', 12, 18, 'Damaged pallets or crushed cartons must be photographed on the receiving dock and reported within 14 calendar days for full credit without restocking fees. Unopened overstock returns are accepted within 30 days.'),
        ('org_acme', 'pass_acme_2', 'Midwest Packaging Terms 2026', 'supplier_terms', 4, 11, 'Standard shipping lead time is 3 business days from Chicago hub. Defective thermal label adhesive rolls qualify for 100% free replacement within 45 days. Voluntary returns carry a 10% restocking fee.'),
        ('org_acme', 'pass_acme_3', 'Apex Barcode & POS Warranty', 'return_rule', 1, 9, 'Rugged 2D Wireless Barcode Scanners (SKU-SCAN-100) and Direct Thermal 4x6 Printers include a 1-year advance hardware swap warranty. Request an RMA ticket within 7 days of failure; Net 45 payment terms apply to approved accounts.'),
        ('org_acme', 'pass_acme_4', 'Acme Warehouse Receiving SOP', 'product_spec', 20, 29, 'Every inbound PO delivery must be checked against the packing slip before recording receipt. Write-offs of 25 or more damaged units require manager confirmation and an audit log reason.')
      ON CONFLICT (org_id, passage_id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_company_playbooks (org_id, auto_approve_limit_usd, safety_stock_days, preferred_order_day, reorder_rules, approver_escalation) VALUES
        ('org_acme', 500.00, 14, 'Tuesday', 'Reorder whenever on_hand <= reorder_point. Combine SKUs from the same supplier into one PO to meet $400 free-freight minimum.', 'POs over $500 require Warehouse Manager (admin) approval before sending to supplier.')
      ON CONFLICT (org_id) DO NOTHING;
    `);

    // Seed Enterprise Supply Co (org_enterprise) — completely isolated second company!
    await client.query(`SELECT set_config('app.tenant_id', 'org_enterprise', true);`);
    await client.query(`
      INSERT INTO inv_suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms, return_policy_summary) VALUES
        ('org_enterprise', 'sup_ent_nordic', 'Nordic Cold-Chain Robotics', 'enterprise@nordic-cold.example.com', 14, 'Net 60', '90-day enterprise SLA replacement with 24-hour courier dispatch.'),
        ('org_enterprise', 'sup_ent_vanguard', 'Vanguard Industrial Pallets', 'accounts@vanguard-ind.example.com', 4, 'Net 30', 'Zero-fee exchange on warped or cracked polymer pallets within 60 days.')
      ON CONFLICT (org_id, supplier_id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_products (org_id, sku, supplier_id, name, category, unit_cost, unit_price, reorder_point, reorder_qty, warehouse_bin, notes) VALUES
        ('org_enterprise', 'ENT-SENS-900', 'sup_ent_nordic', 'Cryogenic IoT Temperature Sensor Probe', 'Cold-Chain', 310.00, 520.00, 10, 25, 'COLD-01', 'NIST-calibrated -80C telemetry probe for pharmaceutical depots.'),
        ('org_enterprise', 'ENT-PAL-HD', 'sup_ent_vanguard', 'Hygienic HDPE Heavy-Duty Pallet 48x40', 'Logistics', 62.00, 98.00, 30, 80, 'YARD-04', 'Static load 10,000 lb washable polymer pallet.')
      ON CONFLICT (org_id, sku) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_stock_movements (org_id, movement_id, sku, movement_type, quantity_delta, reason, reference_id, created_by) VALUES
        ('org_enterprise', 'mov_ent_1', 'ENT-SENS-900', 'initial', 6, 'Enterprise Q4 cold-chain audit (below reorder point)', NULL, 'seed'),
        ('org_enterprise', 'mov_ent_2', 'ENT-PAL-HD', 'initial', 95, 'Enterprise Q4 yard count', NULL, 'seed')
      ON CONFLICT (org_id, movement_id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_knowledge_passages (org_id, passage_id, doc_title, doc_type, line_start, line_end, content) VALUES
        ('org_enterprise', 'pass_ent_1', 'Nordic Cold-Chain Enterprise MSA', 'supplier_terms', 1, 14, 'CONFIDENTIAL ENTERPRISE SUPPLY CO TERMS: Cryogenic sensors carry a 90-day 24-hour courier replacement SLA and Net 60 enterprise billing.')
      ON CONFLICT (org_id, passage_id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO inv_company_playbooks (org_id, auto_approve_limit_usd, safety_stock_days, preferred_order_day, reorder_rules, approver_escalation) VALUES
        ('org_enterprise', 5000.00, 21, 'Monday', 'Maintain 21-day cold-chain safety buffer on all NIST-calibrated probes.', 'VP Operations approves all POs above $5,000.')
      ON CONFLICT (org_id) DO NOTHING;
    `);

    await client.query("COMMIT");
    console.log("Step 21 Neon migration complete: 11 forced-RLS Stockroom Inventory tables created & seeded for org_acme and org_enterprise.");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Migration failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
