/**
 * Step 21 Capstone Domain Data, Semantic Retrieval & Dashboard Composer — Stockroom Inventory
 *
 * All Postgres access flows strictly through `runTenantTransaction` in `src/tenant-db.ts` (RULE-1).
 * When Neon Postgres is not bound (Vitest unit tests), uses `testInvStore` strictly scoped by `orgId`.
 */
import { hasTenantDatabase, runTenantTransaction } from "./tenant-db.js";
import { frameUntrustedText } from "./security.js";
import type { ReorderPlaybook } from "./skills/playbook.js";

export interface SupplierRecord {
  supplier_id: string;
  org_id: string;
  name: string;
  contact_email: string;
  lead_time_days: number;
  payment_terms: string;
  return_policy_summary: string;
  status: string;
  created_at: string;
}

export interface ProductInventoryRow {
  sku: string;
  org_id: string;
  supplier_id: string;
  supplier_name: string;
  name: string;
  category: string;
  unit_cost: number;
  unit_price: number;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  warehouse_bin: string;
  low_stock: boolean;
  stock_value: number;
  notes: string;
  notes_flagged?: boolean;
}

export type MovementType = "initial" | "receipt" | "sale" | "adjustment" | "damage";

export interface StockMovementRecord {
  movement_id: string;
  org_id: string;
  sku: string;
  movement_type: MovementType;
  quantity_delta: number;
  reason: string;
  reference_id: string | null;
  created_by: string;
  created_at: string;
}

export type PoStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "sent"
  | "received"
  | "cancelled"
  | "refused";

export interface PoLineRecord {
  line_id: string;
  org_id: string;
  po_id: string;
  sku: string;
  product_name?: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
}

export interface PurchaseOrderRecord {
  po_id: string;
  org_id: string;
  supplier_id: string;
  supplier_name: string;
  status: PoStatus;
  total_cost: number;
  notes: string;
  notes_flagged?: boolean;
  requested_by: string;
  approved_by: string | null;
  approved_at: string | null;
  received_at: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  refusal_reason: string | null;
  workflow_step: string;
  created_at: string;
  updated_at: string;
  lines: PoLineRecord[];
}

export interface KnowledgePassage {
  passage_id: string;
  org_id: string;
  doc_title: string;
  doc_type: "supplier_terms" | "return_rule" | "product_spec";
  line_start: number;
  line_end: number;
  content: string;
  created_at: string;
}

export interface RetrievalHit {
  passage_id: string;
  doc_title: string;
  doc_type: string;
  citation: string;
  line_start: number;
  line_end: number;
  score: number;
  excerpt: string;
}

export interface RetrievalResult {
  query: string;
  abstained: boolean;
  threshold: number;
  message: string;
  citations: RetrievalHit[];
}

// ---------------------------------------------------------------------------
// In-Memory Test Store (ONLY used in Vitest when Neon Postgres is not bound)
// ---------------------------------------------------------------------------
export class InMemoryInventoryStore {
  readonly suppliers = new Map<string, SupplierRecord>();
  readonly products = new Map<string, Omit<ProductInventoryRow, "supplier_name" | "on_hand" | "low_stock" | "stock_value">>();
  readonly movements: StockMovementRecord[] = [];
  readonly purchaseOrders = new Map<string, Omit<PurchaseOrderRecord, "supplier_name" | "lines">>();
  readonly poLines: PoLineRecord[] = [];
  readonly passages = new Map<string, KnowledgePassage>();
  readonly playbooks = new Map<string, ReorderPlaybook>();

  constructor() {
    this.seed();
  }

  seed(): void {
    const now = "2026-12-01T10:00:00.000Z";
    // Acme Distribution (org_acme)
    const acmeSuppliers: SupplierRecord[] = [
      {
        supplier_id: "sup_acme_pacific",
        org_id: "org_acme",
        name: "Pacific Hardware Wholesale",
        contact_email: "orders@pacifichw.example.com",
        lead_time_days: 5,
        payment_terms: "Net 30",
        return_policy_summary: "Damaged shipments credited within 14 days with photo proof; unopened stock 30 days.",
        status: "active",
        created_at: now,
      },
      {
        supplier_id: "sup_acme_midwest",
        org_id: "org_acme",
        name: "Midwest Packaging & Labels",
        contact_email: "supply@midwestpack.example.com",
        lead_time_days: 3,
        payment_terms: "Net 15",
        return_policy_summary: "100% replacement for defective adhesive rolls within 45 days; 10% restocking fee on over-orders.",
        status: "active",
        created_at: now,
      },
      {
        supplier_id: "sup_acme_apex",
        org_id: "org_acme",
        name: "Apex Barcode & POS Gear",
        contact_email: "channel@apexpos.example.com",
        lead_time_days: 10,
        payment_terms: "Net 45",
        return_policy_summary: "1-year advance swap warranty on scanners and thermal printers; RMA required within 7 days.",
        status: "active",
        created_at: now,
      },
    ];
    for (const s of acmeSuppliers) this.suppliers.set(`${s.org_id}:${s.supplier_id}`, s);

    const acmeProducts = [
      { org_id: "org_acme", sku: "SKU-SCAN-100", supplier_id: "sup_acme_apex", name: "Rugged 2D Wireless Barcode Scanner", category: "Electronics", unit_cost: 88, unit_price: 149, reorder_point: 12, reorder_qty: 20, warehouse_bin: "A-01", notes: "Drop-rated 2m IP65 warehouse scanner with USB-C cradle." },
      { org_id: "org_acme", sku: "SKU-PRNT-200", supplier_id: "sup_acme_apex", name: "Direct Thermal 4x6 Shipping Label Printer", category: "Electronics", unit_cost: 142, unit_price: 229, reorder_point: 6, reorder_qty: 10, warehouse_bin: "A-02", notes: "High-speed 150mm/s printer compatible with standard 4x6 fanfold labels." },
      { org_id: "org_acme", sku: "SKU-LBL-4X6", supplier_id: "sup_acme_midwest", name: "4x6 Thermal Shipping Labels (Roll of 500)", category: "Packaging", unit_cost: 6.5, unit_price: 14, reorder_point: 40, reorder_qty: 100, warehouse_bin: "B-11", notes: "Permanent cold-temp adhesive; fits Direct Thermal 4x6 printers." },
      { org_id: "org_acme", sku: "SKU-BOX-12X9", supplier_id: "sup_acme_midwest", name: "Heavy-Duty Corrugated Mailer 12x9x4 (Bundle 25)", category: "Packaging", unit_cost: 18, unit_price: 34, reorder_point: 20, reorder_qty: 50, warehouse_bin: "B-14", notes: "32-ECT crush-resistant boxes for fragile hardware." },
      { org_id: "org_acme", sku: "SKU-GLV-NIT", supplier_id: "sup_acme_pacific", name: "Cut-Resistant Warehouse Gloves (12-Pack)", category: "Safety", unit_cost: 24, unit_price: 45, reorder_point: 15, reorder_qty: 30, warehouse_bin: "C-03", notes: "ANSI A4 grip gloves for pallet handling." },
    ];
    for (const p of acmeProducts) this.products.set(`${p.org_id}:${p.sku}`, p);

    this.movements.push(
      { movement_id: "mov_acme_1", org_id: "org_acme", sku: "SKU-SCAN-100", movement_type: "initial", quantity_delta: 15, reason: "Opening Q4 count", reference_id: null, created_by: "seed", created_at: now },
      { movement_id: "mov_acme_2", org_id: "org_acme", sku: "SKU-SCAN-100", movement_type: "sale", quantity_delta: -8, reason: "Distributor orders", reference_id: "ord_101", created_by: "seed", created_at: now },
      { movement_id: "mov_acme_3", org_id: "org_acme", sku: "SKU-PRNT-200", movement_type: "initial", quantity_delta: 14, reason: "Opening Q4 count", reference_id: null, created_by: "seed", created_at: now },
      { movement_id: "mov_acme_4", org_id: "org_acme", sku: "SKU-LBL-4X6", movement_type: "initial", quantity_delta: 80, reason: "Opening Q4 count", reference_id: null, created_by: "seed", created_at: now },
      { movement_id: "mov_acme_5", org_id: "org_acme", sku: "SKU-LBL-4X6", movement_type: "sale", quantity_delta: -58, reason: "Peak shipping", reference_id: "ord_102", created_by: "seed", created_at: now },
      { movement_id: "mov_acme_6", org_id: "org_acme", sku: "SKU-BOX-12X9", movement_type: "initial", quantity_delta: 42, reason: "Opening Q4 count", reference_id: null, created_by: "seed", created_at: now },
      { movement_id: "mov_acme_7", org_id: "org_acme", sku: "SKU-GLV-NIT", movement_type: "initial", quantity_delta: 28, reason: "Opening Q4 count", reference_id: null, created_by: "seed", created_at: now }
    );

    this.purchaseOrders.set("org_acme:po_acme_seed_01", {
      po_id: "po_acme_seed_01",
      org_id: "org_acme",
      supplier_id: "sup_acme_midwest",
      status: "pending_approval",
      total_cost: 650,
      notes: "Urgent label restock ahead of winter peak",
      requested_by: "user_bob",
      approved_by: null,
      approved_at: null,
      received_at: null,
      cancelled_by: null,
      cancelled_at: null,
      refusal_reason: null,
      workflow_step: "pending_approval",
      created_at: now,
      updated_at: now,
    });
    this.poLines.push({
      line_id: "pol_acme_1",
      org_id: "org_acme",
      po_id: "po_acme_seed_01",
      sku: "SKU-LBL-4X6",
      quantity: 100,
      unit_cost: 6.5,
      line_total: 650,
    });

    const acmePassages: KnowledgePassage[] = [
      { passage_id: "pass_acme_1", org_id: "org_acme", doc_title: "Pacific Hardware Supplier Agreement", doc_type: "return_rule", line_start: 12, line_end: 18, content: "Damaged pallets or crushed cartons must be photographed on the receiving dock and reported within 14 calendar days for full credit without restocking fees. Unopened overstock returns are accepted within 30 days.", created_at: now },
      { passage_id: "pass_acme_2", org_id: "org_acme", doc_title: "Midwest Packaging Terms 2026", doc_type: "supplier_terms", line_start: 4, line_end: 11, content: "Standard shipping lead time is 3 business days from Chicago hub. Defective thermal label adhesive rolls qualify for 100% free replacement within 45 days. Voluntary returns carry a 10% restocking fee.", created_at: now },
      { passage_id: "pass_acme_3", org_id: "org_acme", doc_title: "Apex Barcode & POS Warranty", doc_type: "return_rule", line_start: 1, line_end: 9, content: "Rugged 2D Wireless Barcode Scanners (SKU-SCAN-100) and Direct Thermal 4x6 Printers include a 1-year advance hardware swap warranty. Request an RMA ticket within 7 days of failure; Net 45 payment terms apply to approved accounts.", created_at: now },
      { passage_id: "pass_acme_4", org_id: "org_acme", doc_title: "Acme Warehouse Receiving SOP", doc_type: "product_spec", line_start: 20, line_end: 29, content: "Every inbound PO delivery must be checked against the packing slip before recording receipt. Write-offs of 25 or more damaged units require manager confirmation and an audit log reason.", created_at: now },
    ];
    for (const p of acmePassages) this.passages.set(`${p.org_id}:${p.passage_id}`, p);

    this.playbooks.set("org_acme", {
      org_id: "org_acme",
      auto_approve_limit_usd: 500,
      safety_stock_days: 14,
      preferred_order_day: "Tuesday",
      reorder_rules: "Reorder whenever on_hand <= reorder_point. Combine SKUs from the same supplier into one PO to meet $400 free-freight minimum.",
      approver_escalation: "POs over $500 require Warehouse Manager (admin) approval before sending to supplier.",
      updated_by: "seed",
      updated_at: now,
    });

    // Enterprise Supply Co (org_enterprise)
    this.suppliers.set("org_enterprise:sup_ent_nordic", {
      supplier_id: "sup_ent_nordic",
      org_id: "org_enterprise",
      name: "Nordic Cold-Chain Robotics",
      contact_email: "enterprise@nordic-cold.example.com",
      lead_time_days: 14,
      payment_terms: "Net 60",
      return_policy_summary: "90-day enterprise SLA replacement with 24-hour courier dispatch.",
      status: "active",
      created_at: now,
    });
    this.suppliers.set("org_enterprise:sup_ent_vanguard", {
      supplier_id: "sup_ent_vanguard",
      org_id: "org_enterprise",
      name: "Vanguard Industrial Pallets",
      contact_email: "accounts@vanguard-ind.example.com",
      lead_time_days: 4,
      payment_terms: "Net 30",
      return_policy_summary: "Zero-fee exchange on warped or cracked polymer pallets within 60 days.",
      status: "active",
      created_at: now,
    });
    this.products.set("org_enterprise:ENT-SENS-900", {
      org_id: "org_enterprise",
      sku: "ENT-SENS-900",
      supplier_id: "sup_ent_nordic",
      name: "Cryogenic IoT Temperature Sensor Probe",
      category: "Cold-Chain",
      unit_cost: 310,
      unit_price: 520,
      reorder_point: 10,
      reorder_qty: 25,
      warehouse_bin: "COLD-01",
      notes: "NIST-calibrated -80C telemetry probe for pharmaceutical depots.",
    });
    this.products.set("org_enterprise:ENT-PAL-HD", {
      org_id: "org_enterprise",
      sku: "ENT-PAL-HD",
      supplier_id: "sup_ent_vanguard",
      name: "Hygienic HDPE Heavy-Duty Pallet 48x40",
      category: "Logistics",
      unit_cost: 62,
      unit_price: 98,
      reorder_point: 30,
      reorder_qty: 80,
      warehouse_bin: "YARD-04",
      notes: "Static load 10,000 lb washable polymer pallet.",
    });
    this.movements.push(
      { movement_id: "mov_ent_1", org_id: "org_enterprise", sku: "ENT-SENS-900", movement_type: "initial", quantity_delta: 6, reason: "Enterprise cold-chain audit", reference_id: null, created_by: "seed", created_at: now },
      { movement_id: "mov_ent_2", org_id: "org_enterprise", sku: "ENT-PAL-HD", movement_type: "initial", quantity_delta: 95, reason: "Enterprise yard count", reference_id: null, created_by: "seed", created_at: now }
    );
    this.passages.set("org_enterprise:pass_ent_1", {
      passage_id: "pass_ent_1",
      org_id: "org_enterprise",
      doc_title: "Nordic Cold-Chain Enterprise MSA",
      doc_type: "supplier_terms",
      line_start: 1,
      line_end: 14,
      content: "CONFIDENTIAL ENTERPRISE SUPPLY CO TERMS: Cryogenic sensors carry a 90-day 24-hour courier replacement SLA and Net 60 enterprise billing.",
      created_at: now,
    });
    this.playbooks.set("org_enterprise", {
      org_id: "org_enterprise",
      auto_approve_limit_usd: 5000,
      safety_stock_days: 21,
      preferred_order_day: "Monday",
      reorder_rules: "Maintain 21-day cold-chain safety buffer on all NIST-calibrated probes.",
      approver_escalation: "VP Operations approves all POs above $5,000.",
      updated_by: "seed",
      updated_at: now,
    });
  }

  reset(): void {
    this.suppliers.clear();
    this.products.clear();
    this.movements.length = 0;
    this.purchaseOrders.clear();
    this.poLines.length = 0;
    this.passages.clear();
    this.playbooks.clear();
    this.seed();
  }
}

export const testInvStore = new InMemoryInventoryStore();
export function resetTestInventory(): void {
  testInvStore.reset();
}

// ---------------------------------------------------------------------------
// Semantic Similarity Engine (Synonym-Expanded Token + Character Trigram Cosine)
// Cites exact (doc_title, line_start-line_end) and abstains below threshold.
// ---------------------------------------------------------------------------
const SYNONYM_GROUPS: string[][] = [
  ["damaged", "crushed", "broken", "defective", "smashed", "faulty", "ruined"],
  ["return", "returns", "refund", "credit", "exchange", "rma", "restocking", "replacement"],
  ["shipping", "delivery", "lead", "freight", "transit", "courier", "dispatch", "arrive"],
  ["scanner", "scanners", "barcode", "handheld", "pos", "reader"],
  ["printer", "printers", "thermal", "label", "labels", "adhesive", "sticker"],
  ["box", "boxes", "carton", "cartons", "mailer", "corrugated", "packaging"],
  ["gloves", "safety", "protective", "cut", "handling", "ppe"],
  ["pallet", "pallets", "hdpe", "polymer", "skid"],
  ["warranty", "swap", "guarantee", "sla", "coverage"],
  ["writeoff", "write-off", "shrinkage", "loss", "confirm", "approval", "manager"],
  ["cold", "cryogenic", "temperature", "sensor", "probe", "pharma"],
  ["payment", "terms", "net", "invoice", "billing"],
];

const SYNONYM_LOOKUP = new Map<string, string>();
for (const group of SYNONYM_GROUPS) {
  const canonical = group[0];
  for (const w of group) SYNONYM_LOOKUP.set(w, canonical);
}

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "for", "of", "to", "in", "on", "with", "at", "by", "from",
  "is", "are", "was", "were", "be", "can", "do", "does", "what", "which", "how", "our", "we", "us", "my",
]);

function normalizeTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w))
    .map((w) => {
      const stem = w.endsWith("s") && w.length > 4 ? w.slice(0, -1) : w;
      return SYNONYM_LOOKUP.get(w) ?? SYNONYM_LOOKUP.get(stem) ?? stem;
    });
}

export function semanticScore(query: string, docText: string): number {
  const qTokens = normalizeTokens(query);
  const dTokens = normalizeTokens(docText);
  if (qTokens.length === 0 || dTokens.length === 0) return 0;

  const dFreq = new Map<string, number>();
  for (const t of dTokens) dFreq.set(t, (dFreq.get(t) ?? 0) + 1);
  const qSet = new Set(qTokens);

  let matched = 0;
  let weighted = 0;
  for (const qt of qSet) {
    if (dFreq.has(qt)) {
      matched += 1;
      weighted += 1 + Math.min(0.5, (dFreq.get(qt)! - 1) * 0.15);
    } else {
      // Partial prefix overlap for domain stems
      const partial = dTokens.some((dt) => dt.length >= 4 && qt.length >= 4 && (dt.startsWith(qt.slice(0, 4)) || qt.startsWith(dt.slice(0, 4))));
      if (partial) {
        matched += 0.5;
        weighted += 0.5;
      }
    }
  }
  const recall = matched / qSet.size;
  const density = weighted / Math.sqrt(qSet.size * Math.max(8, dTokens.length));
  return Number(Math.min(1, recall * 0.72 + density * 0.35).toFixed(4));
}

export const RETRIEVAL_ABSTAIN_THRESHOLD = 0.36;

// ---------------------------------------------------------------------------
// Data Access Operations (Forced Neon RLS via tenant-db.ts)
// ---------------------------------------------------------------------------
export async function listSuppliersForOrg(env: Record<string, any> | undefined, orgId: string): Promise<SupplierRecord[]> {
  if (!hasTenantDatabase(env)) {
    return Array.from(testInvStore.suppliers.values())
      .filter((s) => s.org_id === orgId)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  return runTenantTransaction(env, orgId, "inventory.list_suppliers", async (client) => {
    const res = await client.query(
      `SELECT supplier_id, org_id, name, contact_email, lead_time_days, payment_terms, return_policy_summary, status, created_at
       FROM inv_suppliers WHERE org_id = $1 ORDER BY name ASC;`,
      [orgId]
    );
    return res.rows.map((r) => ({
      supplier_id: String(r.supplier_id),
      org_id: String(r.org_id),
      name: String(r.name),
      contact_email: String(r.contact_email),
      lead_time_days: Number(r.lead_time_days),
      payment_terms: String(r.payment_terms),
      return_policy_summary: String(r.return_policy_summary),
      status: String(r.status),
      created_at: new Date(r.created_at).toISOString(),
    }));
  });
}

export async function addSupplierForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  input: {
    name: string;
    contact_email: string;
    lead_time_days: number;
    payment_terms: string;
    return_policy_summary: string;
  }
): Promise<SupplierRecord> {
  const supplierId = `sup_${orgId.replace(/^org_/, "")}_${Date.now().toString(36)}`;
  const now = new Date().toISOString();
  const record: SupplierRecord = {
    supplier_id: supplierId,
    org_id: orgId,
    name: frameUntrustedText(input.name, 120).text,
    contact_email: input.contact_email.trim().toLowerCase(),
    lead_time_days: input.lead_time_days,
    payment_terms: frameUntrustedText(input.payment_terms, 60).text,
    return_policy_summary: frameUntrustedText(input.return_policy_summary, 240).text,
    status: "active",
    created_at: now,
  };
  if (!hasTenantDatabase(env)) {
    testInvStore.suppliers.set(`${orgId}:${supplierId}`, record);
    return record;
  }
  return runTenantTransaction(env, orgId, "inventory.add_supplier", async (client) => {
    await client.query(
      `INSERT INTO inv_suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms, return_policy_summary, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active');`,
      [orgId, supplierId, record.name, record.contact_email, record.lead_time_days, record.payment_terms, record.return_policy_summary]
    );
    return record;
  });
}

export async function listInventoryForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  filters?: { low_stock_only?: boolean; category?: string; supplier_id?: string; search?: string; limit?: number }
): Promise<ProductInventoryRow[]> {
  const limit = Math.min(100, Math.max(1, filters?.limit ?? 50));

  if (!hasTenantDatabase(env)) {
    const rows: ProductInventoryRow[] = [];
    for (const p of testInvStore.products.values()) {
      if (p.org_id !== orgId) continue;
      if (filters?.category && p.category.toLowerCase() !== filters.category.toLowerCase()) continue;
      if (filters?.supplier_id && p.supplier_id !== filters.supplier_id) continue;
      const sup = testInvStore.suppliers.get(`${orgId}:${p.supplier_id}`);
      const onHand = testInvStore.movements
        .filter((m) => m.org_id === orgId && m.sku === p.sku)
        .reduce((acc, m) => acc + m.quantity_delta, 0);
      const lowStock = onHand <= p.reorder_point;
      if (filters?.low_stock_only && !lowStock) continue;
      const framedNotes = frameUntrustedText(p.notes, 200);
      if (filters?.search) {
        const needle = filters.search.toLowerCase();
        const hay = `${p.sku} ${p.name} ${p.category} ${p.notes} ${sup?.name ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      rows.push({
        ...p,
        supplier_name: sup?.name ?? p.supplier_id,
        on_hand: onHand,
        low_stock: lowStock,
        stock_value: Number((Math.max(0, onHand) * p.unit_cost).toFixed(2)),
        notes: framedNotes.text,
        notes_flagged: framedNotes.flagged || undefined,
      });
    }
    return rows.sort((a, b) => Number(b.low_stock) - Number(a.low_stock) || a.sku.localeCompare(b.sku)).slice(0, limit);
  }

  return runTenantTransaction(env, orgId, "inventory.list", async (client) => {
    const res = await client.query(
      `SELECT p.sku, p.org_id, p.supplier_id, s.name AS supplier_name, p.name, p.category,
              p.unit_cost::float8 AS unit_cost, p.unit_price::float8 AS unit_price,
              p.reorder_point, p.reorder_qty, p.warehouse_bin, p.notes,
              COALESCE(SUM(m.quantity_delta), 0)::int AS on_hand
       FROM inv_products p
       JOIN inv_suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
       LEFT JOIN inv_stock_movements m ON m.org_id = p.org_id AND m.sku = p.sku
       WHERE p.org_id = $1
         AND ($2::text IS NULL OR LOWER(p.category) = LOWER($2))
         AND ($3::text IS NULL OR p.supplier_id = $3)
       GROUP BY p.org_id, p.sku, s.name
       ORDER BY (COALESCE(SUM(m.quantity_delta), 0) <= p.reorder_point) DESC, p.sku ASC;`,
      [orgId, filters?.category ?? null, filters?.supplier_id ?? null]
    );
    let rows: ProductInventoryRow[] = res.rows.map((r) => {
      const onHand = Number(r.on_hand ?? 0);
      const reorderPoint = Number(r.reorder_point ?? 0);
      const unitCost = Number(r.unit_cost ?? 0);
      const framed = frameUntrustedText(String(r.notes ?? ""), 200);
      return {
        sku: String(r.sku),
        org_id: String(r.org_id),
        supplier_id: String(r.supplier_id),
        supplier_name: String(r.supplier_name),
        name: String(r.name),
        category: String(r.category),
        unit_cost: unitCost,
        unit_price: Number(r.unit_price ?? 0),
        on_hand: onHand,
        reorder_point: reorderPoint,
        reorder_qty: Number(r.reorder_qty ?? 0),
        warehouse_bin: String(r.warehouse_bin ?? "A-01"),
        low_stock: onHand <= reorderPoint,
        stock_value: Number((Math.max(0, onHand) * unitCost).toFixed(2)),
        notes: framed.text,
        notes_flagged: framed.flagged || undefined,
      };
    });
    if (filters?.low_stock_only) rows = rows.filter((r) => r.low_stock);
    if (filters?.search) {
      const needle = filters.search.toLowerCase();
      rows = rows.filter((r) => `${r.sku} ${r.name} ${r.category} ${r.notes} ${r.supplier_name}`.toLowerCase().includes(needle));
    }
    return rows.slice(0, limit);
  });
}

export async function listPurchaseOrdersForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  statusFilter?: PoStatus,
  limit = 25
): Promise<PurchaseOrderRecord[]> {
  if (!hasTenantDatabase(env)) {
    const out: PurchaseOrderRecord[] = [];
    for (const po of testInvStore.purchaseOrders.values()) {
      if (po.org_id !== orgId) continue;
      if (statusFilter && po.status !== statusFilter) continue;
      const sup = testInvStore.suppliers.get(`${orgId}:${po.supplier_id}`);
      const lines = testInvStore.poLines
        .filter((l) => l.org_id === orgId && l.po_id === po.po_id)
        .map((l) => ({
          ...l,
          product_name: testInvStore.products.get(`${orgId}:${l.sku}`)?.name ?? l.sku,
        }));
      const framed = frameUntrustedText(po.notes, 240);
      out.push({
        ...po,
        supplier_name: sup?.name ?? po.supplier_id,
        notes: framed.text,
        notes_flagged: framed.flagged || undefined,
        lines,
      });
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit);
  }

  return runTenantTransaction(env, orgId, "inventory.list_pos", async (client) => {
    const res = await client.query(
      `SELECT po.*, s.name AS supplier_name
       FROM inv_purchase_orders po
       JOIN inv_suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
       WHERE po.org_id = $1 AND ($2::text IS NULL OR po.status = $2)
       ORDER BY po.created_at DESC
       LIMIT $3;`,
      [orgId, statusFilter ?? null, limit]
    );
    const poIds = res.rows.map((r) => String(r.po_id));
    const linesByPo = new Map<string, PoLineRecord[]>();
    if (poIds.length > 0) {
      const lRes = await client.query(
        `SELECT l.line_id, l.org_id, l.po_id, l.sku, p.name AS product_name, l.quantity, l.unit_cost::float8 AS unit_cost
         FROM inv_po_lines l
         JOIN inv_products p ON p.org_id = l.org_id AND p.sku = l.sku
         WHERE l.org_id = $1 AND l.po_id = ANY($2::text[]);`,
        [orgId, poIds]
      );
      for (const r of lRes.rows) {
        const list = linesByPo.get(String(r.po_id)) ?? [];
        const qty = Number(r.quantity);
        const unitCost = Number(r.unit_cost);
        list.push({
          line_id: String(r.line_id),
          org_id: String(r.org_id),
          po_id: String(r.po_id),
          sku: String(r.sku),
          product_name: String(r.product_name),
          quantity: qty,
          unit_cost: unitCost,
          line_total: Number((qty * unitCost).toFixed(2)),
        });
        linesByPo.set(String(r.po_id), list);
      }
    }

    return res.rows.map((r) => {
      const framed = frameUntrustedText(String(r.notes ?? ""), 240);
      return {
        po_id: String(r.po_id),
        org_id: String(r.org_id),
        supplier_id: String(r.supplier_id),
        supplier_name: String(r.supplier_name),
        status: r.status as PoStatus,
        total_cost: Number(r.total_cost),
        notes: framed.text,
        notes_flagged: framed.flagged || undefined,
        requested_by: String(r.requested_by),
        approved_by: r.approved_by ? String(r.approved_by) : null,
        approved_at: r.approved_at ? new Date(r.approved_at).toISOString() : null,
        received_at: r.received_at ? new Date(r.received_at).toISOString() : null,
        cancelled_by: r.cancelled_by ? String(r.cancelled_by) : null,
        cancelled_at: r.cancelled_at ? new Date(r.cancelled_at).toISOString() : null,
        refusal_reason: r.refusal_reason ? String(r.refusal_reason) : null,
        workflow_step: String(r.workflow_step),
        created_at: new Date(r.created_at).toISOString(),
        updated_at: new Date(r.updated_at).toISOString(),
        lines: linesByPo.get(String(r.po_id)) ?? [],
      };
    });
  });
}

export async function getPurchaseOrderForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  poId: string
): Promise<PurchaseOrderRecord | null> {
  const all = await listPurchaseOrdersForOrg(env, orgId, undefined, 200);
  return all.find((p) => p.po_id === poId) ?? null;
}

export async function searchSupplierTermsForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  query: string,
  topK = 3
): Promise<RetrievalResult> {
  let passages: KnowledgePassage[];
  if (!hasTenantDatabase(env)) {
    passages = Array.from(testInvStore.passages.values()).filter((p) => p.org_id === orgId);
  } else {
    passages = await runTenantTransaction(env, orgId, "inventory.search_terms", async (client) => {
      const res = await client.query(
        `SELECT passage_id, org_id, doc_title, doc_type, line_start, line_end, content, created_at
         FROM inv_knowledge_passages WHERE org_id = $1;`,
        [orgId]
      );
      return res.rows.map((r) => ({
        passage_id: String(r.passage_id),
        org_id: String(r.org_id),
        doc_title: String(r.doc_title),
        doc_type: r.doc_type as KnowledgePassage["doc_type"],
        line_start: Number(r.line_start),
        line_end: Number(r.line_end),
        content: String(r.content),
        created_at: new Date(r.created_at).toISOString(),
      }));
    });
  }

  const scored: RetrievalHit[] = passages
    .map((p) => {
      const score = semanticScore(query, `${p.doc_title} ${p.doc_type} ${p.content}`);
      return {
        passage_id: p.passage_id,
        doc_title: p.doc_title,
        doc_type: p.doc_type,
        citation: `${p.doc_title} (lines ${p.line_start}-${p.line_end})`,
        line_start: p.line_start,
        line_end: p.line_end,
        score,
        excerpt: frameUntrustedText(p.content, 320).text,
      };
    })
    .filter((h) => h.score >= RETRIEVAL_ABSTAIN_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  if (scored.length === 0) {
    return {
      query,
      abstained: true,
      threshold: RETRIEVAL_ABSTAIN_THRESHOLD,
      message: `Abstained: no supplier terms or return-rule passages for company '${orgId}' met the confidence threshold (${RETRIEVAL_ABSTAIN_THRESHOLD}). Do not guess policy terms; ask a manager to add the relevant document.`,
      citations: [],
    };
  }

  return {
    query,
    abstained: false,
    threshold: RETRIEVAL_ABSTAIN_THRESHOLD,
    message: `Found ${scored.length} grounded passage(s) for company '${orgId}'. Cite the document title and line numbers in your answer.`,
    citations: scored,
  };
}

export async function addKnowledgePassageForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  input: {
    doc_title: string;
    doc_type: "supplier_terms" | "return_rule" | "product_spec";
    line_start: number;
    line_end: number;
    content: string;
  }
): Promise<KnowledgePassage> {
  const passageId = `pass_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  const record: KnowledgePassage = {
    passage_id: passageId,
    org_id: orgId,
    doc_title: frameUntrustedText(input.doc_title, 120).text,
    doc_type: input.doc_type,
    line_start: input.line_start,
    line_end: Math.max(input.line_start, input.line_end),
    content: frameUntrustedText(input.content, 800).text,
    created_at: now,
  };
  if (!hasTenantDatabase(env)) {
    testInvStore.passages.set(`${orgId}:${passageId}`, record);
    return record;
  }
  return runTenantTransaction(env, orgId, "inventory.add_passage", async (client) => {
    await client.query(
      `INSERT INTO inv_knowledge_passages (org_id, passage_id, doc_title, doc_type, line_start, line_end, content)
       VALUES ($1, $2, $3, $4, $5, $6, $7);`,
      [orgId, passageId, record.doc_title, record.doc_type, record.line_start, record.line_end, record.content]
    );
    return record;
  });
}

export async function loadPlaybookForOrg(
  env: Record<string, any> | undefined,
  orgId: string
): Promise<ReorderPlaybook> {
  const fallback: ReorderPlaybook = {
    org_id: orgId,
    auto_approve_limit_usd: 500,
    safety_stock_days: 14,
    preferred_order_day: "Tuesday",
    reorder_rules: "Reorder whenever on_hand <= reorder_point.",
    approver_escalation: "Manager approval required before sending POs.",
    updated_by: "default",
    updated_at: "2026-12-01T00:00:00.000Z",
  };
  if (!hasTenantDatabase(env)) {
    return testInvStore.playbooks.get(orgId) ?? fallback;
  }
  return runTenantTransaction(env, orgId, "inventory.get_playbook", async (client) => {
    const res = await client.query(
      `SELECT org_id, auto_approve_limit_usd::float8 AS auto_approve_limit_usd, safety_stock_days,
              preferred_order_day, reorder_rules, approver_escalation, updated_by, updated_at
       FROM inv_company_playbooks WHERE org_id = $1;`,
      [orgId]
    );
    if (res.rows.length === 0) return fallback;
    const r = res.rows[0];
    return {
      org_id: String(r.org_id),
      auto_approve_limit_usd: Number(r.auto_approve_limit_usd),
      safety_stock_days: Number(r.safety_stock_days),
      preferred_order_day: String(r.preferred_order_day),
      reorder_rules: String(r.reorder_rules),
      approver_escalation: String(r.approver_escalation),
      updated_by: String(r.updated_by),
      updated_at: new Date(r.updated_at).toISOString(),
    };
  });
}

export async function savePlaybookForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  updatedBy: string,
  input: {
    auto_approve_limit_usd: number;
    safety_stock_days: number;
    preferred_order_day: string;
    reorder_rules: string;
    approver_escalation: string;
  }
): Promise<ReorderPlaybook> {
  const pb: ReorderPlaybook = {
    org_id: orgId,
    auto_approve_limit_usd: input.auto_approve_limit_usd,
    safety_stock_days: input.safety_stock_days,
    preferred_order_day: frameUntrustedText(input.preferred_order_day, 30).text,
    reorder_rules: frameUntrustedText(input.reorder_rules, 400).text,
    approver_escalation: frameUntrustedText(input.approver_escalation, 300).text,
    updated_by: updatedBy,
    updated_at: new Date().toISOString(),
  };
  if (!hasTenantDatabase(env)) {
    testInvStore.playbooks.set(orgId, pb);
    return pb;
  }
  return runTenantTransaction(env, orgId, "inventory.save_playbook", async (client) => {
    await client.query(
      `INSERT INTO inv_company_playbooks (org_id, auto_approve_limit_usd, safety_stock_days, preferred_order_day, reorder_rules, approver_escalation, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (org_id) DO UPDATE SET
         auto_approve_limit_usd = EXCLUDED.auto_approve_limit_usd,
         safety_stock_days = EXCLUDED.safety_stock_days,
         preferred_order_day = EXCLUDED.preferred_order_day,
         reorder_rules = EXCLUDED.reorder_rules,
         approver_escalation = EXCLUDED.approver_escalation,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW();`,
      [orgId, pb.auto_approve_limit_usd, pb.safety_stock_days, pb.preferred_order_day, pb.reorder_rules, pb.approver_escalation, updatedBy]
    );
    return pb;
  });
}

// ---------------------------------------------------------------------------
// Generative UI Intent-to-Panels Mapping
// ---------------------------------------------------------------------------
export type DashboardIntent =
  | "stock_overview"
  | "low_stock_alert"
  | "po_pipeline"
  | "supplier_review"
  | "policy_and_stock_audit";

export type DashboardPanelId =
  | "kpi"
  | "low_stock"
  | "po_pipeline"
  | "supplier_breakdown"
  | "insights"
  | "events_pulse";

export function defaultPanelsForInventoryIntent(intent: DashboardIntent): DashboardPanelId[] {
  switch (intent) {
    case "low_stock_alert":
      return ["kpi", "low_stock", "po_pipeline", "events_pulse"];
    case "po_pipeline":
      return ["kpi", "po_pipeline", "supplier_breakdown"];
    case "supplier_review":
      return ["kpi", "supplier_breakdown", "insights", "low_stock"];
    case "policy_and_stock_audit":
      return ["kpi", "low_stock", "insights", "events_pulse"];
    case "stock_overview":
    default:
      return ["kpi", "low_stock", "po_pipeline", "supplier_breakdown", "events_pulse"];
  }
}
