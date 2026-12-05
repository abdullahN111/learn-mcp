import { hasTenantDatabase, runTenantTransaction } from "./tenant-db.js";
import { logStructured, withSpan } from "./observability.js";
import { verifyBillingForBackgroundWork } from "./billing.js";

export const IMPORT_QUEUE_NAME = "learn-mcp-step-20-order-imports";
export const IMPORT_DLQ_NAME = "learn-mcp-step-20-order-imports-dlq";
export const IMPORT_BATCH_SIZE = 50;
export const MAX_CSV_BYTES = 100_000;
export const MAX_IMPORT_ROWS = 500;
export const SAMPLE_FAILURE_LIMIT = 10;

const ALLOWED_IMPORT_ROLES = new Set(["admin", "member"]);

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface CsvOrderRow {
  rowNumber: number;
  customer_id: string;
  product_id: string;
  quantity: string;
  unit_price: string;
  order_date?: string;
}

export interface OrderImportBatchMessage {
  importId: string;
  batchIndex: number;
  totalBatches: number;
  tenant: TenantEnvelope;
  rows: CsvOrderRow[];
}

export interface ImportRowRecord {
  row_number: number;
  status: "done" | "failed";
  order_id: string | null;
  error_reason: string | null;
}

export interface ImportRecord {
  import_id: string;
  org_id: string;
  user_id: string;
  status: "queued" | "processing" | "completed" | "completed_with_errors" | "refused" | "failed";
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  status_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface ImportStatusSummary {
  import_id: string;
  orgId: string;
  status: ImportRecord["status"];
  finished: boolean;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  status_reason: string | null;
  failure_summary: Array<{ reason: string; count: number }>;
  sample_failures: Array<{ row_number: number; reason: string }>;
  truncated_failures: number;
}

export interface QueueProducerLike<T = OrderImportBatchMessage> {
  send(message: T): Promise<void>;
  sendBatch(messages: Array<{ body: T }>): Promise<void>;
}

export interface QueueMessageLike<T = OrderImportBatchMessage> {
  readonly id: string;
  readonly body: T;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface MessageBatchLike<T = OrderImportBatchMessage> {
  readonly queue: string;
  readonly messages: ReadonlyArray<QueueMessageLike<T>>;
}

// ---------------------------------------------------------------------------
// CSV Parsing & Row Validation
// ---------------------------------------------------------------------------
function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

const REQUIRED_HEADERS = ["customer_id", "product_id", "quantity", "unit_price"] as const;

export function parseOrderCsv(csvText: string): CsvOrderRow[] {
  if (new TextEncoder().encode(csvText).byteLength > MAX_CSV_BYTES) {
    throw new Error(`CSV exceeds maximum allowed size of ${MAX_CSV_BYTES} bytes.`);
  }

  const rawLines = csvText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim().length > 0);

  if (rawLines.length < 2) {
    throw new Error(
      "CSV must include a header line and at least one data row. Required columns: customer_id,product_id,quantity,unit_price (optional: order_date)."
    );
  }

  const headers = splitCsvLine(rawLines[0]).map((h) => h.toLowerCase());
  const missing = REQUIRED_HEADERS.filter((req) => !headers.includes(req));
  if (missing.length > 0) {
    throw new Error(
      `Invalid CSV header: missing required column(s): ${missing.join(", ")}. Expected columns: customer_id,product_id,quantity,unit_price[,order_date].`
    );
  }

  const dataLines = rawLines.slice(1);
  if (dataLines.length > MAX_IMPORT_ROWS) {
    throw new Error(
      `CSV has ${dataLines.length} rows, exceeding the per-call limit of ${MAX_IMPORT_ROWS} rows.`
    );
  }

  const idxCustomer = headers.indexOf("customer_id");
  const idxProduct = headers.indexOf("product_id");
  const idxQty = headers.indexOf("quantity");
  const idxPrice = headers.indexOf("unit_price");
  const idxDate = headers.indexOf("order_date");

  return dataLines.map((line, i) => {
    const cols = splitCsvLine(line);
    return {
      rowNumber: i + 1,
      customer_id: cols[idxCustomer] ?? "",
      product_id: cols[idxProduct] ?? "",
      quantity: cols[idxQty] ?? "",
      unit_price: cols[idxPrice] ?? "",
      ...(idxDate >= 0 && cols[idxDate] ? { order_date: cols[idxDate] } : {}),
    };
  });
}

export function splitIntoBatches<T>(items: T[], batchSize = IMPORT_BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches;
}

export function validateImportRow(row: CsvOrderRow):
  | {
      ok: true;
      parsed: {
        customer_id: string;
        product_id: string;
        quantity: number;
        unit_price: number;
        order_date: string;
      };
    }
  | { ok: false; reason: string } {
  if (!row.customer_id) return { ok: false, reason: "Missing customer_id" };
  if (!row.product_id) return { ok: false, reason: "Missing product_id" };

  const qty = Number(row.quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 10_000) {
    return { ok: false, reason: `Invalid quantity '${row.quantity}' (must be integer 1..10000)` };
  }

  const price = Number(row.unit_price);
  if (!Number.isFinite(price) || price <= 0 || price > 1_000_000) {
    return { ok: false, reason: `Invalid unit_price '${row.unit_price}' (must be > 0)` };
  }

  let orderDateIso = new Date().toISOString();
  if (row.order_date) {
    const parsedTime = Date.parse(row.order_date);
    if (Number.isNaN(parsedTime)) {
      return { ok: false, reason: `Invalid order_date '${row.order_date}' (use ISO-8601 date)` };
    }
    orderDateIso = new Date(parsedTime).toISOString();
  }

  return {
    ok: true,
    parsed: {
      customer_id: row.customer_id,
      product_id: row.product_id,
      quantity: qty,
      unit_price: price,
      order_date: orderDateIso,
    },
  };
}

export function deterministicOrderId(importId: string, rowNumber: number): string {
  return `ord_imp_${importId}_r${rowNumber}`;
}

export function deterministicItemId(importId: string, rowNumber: number): string {
  return `item_imp_${importId}_r${rowNumber}`;
}

export function isTerminalImportStatus(status: ImportRecord["status"]): boolean {
  return (
    status === "completed" ||
    status === "completed_with_errors" ||
    status === "refused" ||
    status === "failed"
  );
}

// ---------------------------------------------------------------------------
// In-Memory Test Harness (used ONLY when DATABASE_URL / ORDER_IMPORTS_QUEUE
// are absent in local Node Vitest unit tests)
// ---------------------------------------------------------------------------
export class InMemoryImportStore {
  readonly imports = new Map<string, ImportRecord>(); // key: `${orgId}:${importId}`
  readonly rows = new Map<string, ImportRowRecord>(); // key: `${orgId}:${importId}:${rowNumber}`
  readonly orders = new Map<string, { order_id: string; org_id: string; customer_id: string; product_id: string; quantity: number; unit_price: number }>();
  readonly validCustomers = new Map<string, Set<string>>([
    ["org_acme", new Set(["cust_01", "cust_acme_northwind", "cust_acme_ridgeway", "cust_acme_harbor"])],
    ["org_enterprise", new Set(["cust_ent_apex", "cust_ent_meridian"])],
  ]);
  readonly validProducts = new Map<string, Set<string>>([
    ["org_acme", new Set(["prod_mouse", "prod_keyboard", "prod_headphones"])],
    ["org_enterprise", new Set(["prod_mouse", "prod_keyboard", "prod_headphones"])],
  ]);

  clear(): void {
    this.imports.clear();
    this.rows.clear();
    this.orders.clear();
  }
}

export class InMemoryQueue<T = OrderImportBatchMessage> implements QueueProducerLike<T> {
  readonly sent: T[] = [];

  async send(message: T): Promise<void> {
    this.sent.push(structuredClone(message));
  }

  async sendBatch(messages: Array<{ body: T }>): Promise<void> {
    for (const m of messages) {
      this.sent.push(structuredClone(m.body));
    }
  }

  clear(): void {
    this.sent.length = 0;
  }
}

export const testImportStore = new InMemoryImportStore();
export const testImportQueue = new InMemoryQueue<OrderImportBatchMessage>();

async function runTenantTx<T>(
  env: Record<string, any> | undefined,
  orgId: string,
  operation: string,
  fn: (client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }) => Promise<T>
): Promise<T> {
  return runTenantTransaction(env, orgId, operation, fn);
}

// ---------------------------------------------------------------------------
// Store Operations (Neon RLS in production, InMemoryImportStore in unit tests)
// ---------------------------------------------------------------------------
export async function createImportRecord(
  env: Record<string, any> | undefined,
  tenant: TenantEnvelope,
  importId: string,
  totalRows: number
): Promise<ImportRecord> {
  const nowIso = new Date().toISOString();
  if (!hasTenantDatabase(env)) {
    const rec: ImportRecord = {
      import_id: importId,
      org_id: tenant.orgId,
      user_id: tenant.userId,
      status: "queued",
      total_rows: totalRows,
      rows_done: 0,
      rows_failed: 0,
      status_reason: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    testImportStore.imports.set(`${tenant.orgId}:${importId}`, rec);
    return rec;
  }

  return runTenantTx(env, tenant.orgId, "imports.create", async (client) => {
    const res = await client.query(
      `INSERT INTO imports (import_id, org_id, user_id, status, total_rows, rows_done, rows_failed, created_at, updated_at)
       VALUES ($1, $2, $3, 'queued', $4, 0, 0, NOW(), NOW())
       RETURNING import_id, org_id, user_id, status, total_rows, rows_done, rows_failed, status_reason, created_at, updated_at;`,
      [importId, tenant.orgId, tenant.userId, totalRows]
    );
    const r = res.rows[0];
    return {
      import_id: String(r.import_id),
      org_id: String(r.org_id),
      user_id: String(r.user_id),
      status: r.status,
      total_rows: Number(r.total_rows),
      rows_done: Number(r.rows_done),
      rows_failed: Number(r.rows_failed),
      status_reason: r.status_reason ? String(r.status_reason) : null,
      created_at: new Date(r.created_at).toISOString(),
      updated_at: new Date(r.updated_at).toISOString(),
    };
  });
}

export async function getImportStatusForUser(
  env: Record<string, any> | undefined,
  tenant: { orgId: string; userId: string },
  importId: string
): Promise<ImportStatusSummary | null> {
  if (!hasTenantDatabase(env)) {
    const rec = testImportStore.imports.get(`${tenant.orgId}:${importId}`);
    if (!rec || rec.user_id !== tenant.userId) return null;

    const failedRows: Array<{ row_number: number; reason: string }> = [];
    for (const [k, row] of testImportStore.rows.entries()) {
      if (k.startsWith(`${tenant.orgId}:${importId}:`) && row.status === "failed") {
        failedRows.push({ row_number: row.row_number, reason: row.error_reason || "Unknown error" });
      }
    }
    failedRows.sort((a, b) => a.row_number - b.row_number);
    return formatStatusSummary(rec, failedRows);
  }

  return runTenantTx(env, tenant.orgId, "imports.status", async (client) => {
    const impRes = await client.query(
      `SELECT import_id, org_id, user_id, status, total_rows, rows_done, rows_failed, status_reason, created_at, updated_at
       FROM imports
       WHERE import_id = $1 AND org_id = $2 AND user_id = $3;`,
      [importId, tenant.orgId, tenant.userId]
    );
    if (impRes.rows.length === 0) return null;
    const r = impRes.rows[0];
    const rec: ImportRecord = {
      import_id: String(r.import_id),
      org_id: String(r.org_id),
      user_id: String(r.user_id),
      status: r.status,
      total_rows: Number(r.total_rows),
      rows_done: Number(r.rows_done),
      rows_failed: Number(r.rows_failed),
      status_reason: r.status_reason ? String(r.status_reason) : null,
      created_at: new Date(r.created_at).toISOString(),
      updated_at: new Date(r.updated_at).toISOString(),
    };

    const [groupedRes, sampleRes] = await Promise.all([
      client.query(
        `SELECT COALESCE(error_reason, 'Unknown error') AS reason, COUNT(*)::int AS count
         FROM import_rows
         WHERE import_id = $1 AND org_id = $2 AND status = 'failed'
         GROUP BY error_reason
         ORDER BY count DESC
         LIMIT 10;`,
        [importId, tenant.orgId]
      ),
      client.query(
        `SELECT row_number, COALESCE(error_reason, 'Unknown error') AS reason
         FROM import_rows
         WHERE import_id = $1 AND org_id = $2 AND status = 'failed'
         ORDER BY row_number ASC
         LIMIT $3;`,
        [importId, tenant.orgId, SAMPLE_FAILURE_LIMIT]
      ),
    ]);

    const sampleFailures = sampleRes.rows.map((s) => ({
      row_number: Number(s.row_number),
      reason: String(s.reason),
    }));

    return {
      import_id: rec.import_id,
      orgId: rec.org_id,
      status: rec.status,
      finished: isTerminalImportStatus(rec.status),
      total_rows: rec.total_rows,
      rows_done: rec.rows_done,
      rows_failed: rec.rows_failed,
      status_reason: rec.status_reason,
      failure_summary: groupedRes.rows.map((g) => ({
        reason: String(g.reason),
        count: Number(g.count),
      })),
      sample_failures: sampleFailures,
      truncated_failures: Math.max(0, rec.rows_failed - sampleFailures.length),
    };
  });
}

function formatStatusSummary(
  rec: ImportRecord,
  failedRows: Array<{ row_number: number; reason: string }>
): ImportStatusSummary {
  const counts = new Map<string, number>();
  for (const f of failedRows) {
    counts.set(f.reason, (counts.get(f.reason) ?? 0) + 1);
  }
  const failureSummary = [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const sampleFailures = failedRows.slice(0, SAMPLE_FAILURE_LIMIT);
  return {
    import_id: rec.import_id,
    orgId: rec.org_id,
    status: rec.status,
    finished: isTerminalImportStatus(rec.status),
    total_rows: rec.total_rows,
    rows_done: rec.rows_done,
    rows_failed: rec.rows_failed,
    status_reason: rec.status_reason,
    failure_summary: failureSummary,
    sample_failures: sampleFailures,
    truncated_failures: Math.max(0, rec.rows_failed - sampleFailures.length),
  };
}

// ---------------------------------------------------------------------------
// Runtime Authority Re-Check (re-checks D1 membership & role before each batch)
// ---------------------------------------------------------------------------
export async function verifyImportAuthority(
  env: Record<string, any> | undefined,
  tenant: TenantEnvelope
): Promise<{ authorized: true; role: string } | { authorized: false; reason: string }> {
  if (!env?.DB) {
    // In local unit tests without D1 bound, allow unless a mock DB is provided
    return { authorized: true, role: "admin" };
  }

  const member = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
  )
    .bind(tenant.userId, tenant.orgId)
    .first();

  if (!member || member.organizationId !== tenant.orgId) {
    return {
      authorized: false,
      reason: `Refused: user '${tenant.userId}' is no longer a member of company '${tenant.orgId}'.`,
    };
  }

  const role = String(member.role || "").toLowerCase();
  if (!ALLOWED_IMPORT_ROLES.has(role)) {
    return {
      authorized: false,
      reason: `Refused: user '${tenant.userId}' role '${role || "none"}' is not permitted to import orders.`,
    };
  }

  return { authorized: true, role };
}

// ---------------------------------------------------------------------------
// Queue Consumers: Main Queue + Dead-Letter Queue
// ---------------------------------------------------------------------------
/**
 * Marks an import as failed if enqueueing fails after creating the imports row,
 * preventing orphaned 'queued' jobs that will never receive a consumer batch.
 */
export async function markImportFailed(
  env: Record<string, any> | undefined,
  orgId: string,
  importId: string,
  reason: string
): Promise<void> {
  if (!hasTenantDatabase(env)) {
    const rec = testImportStore.imports.get(`${orgId}:${importId}`);
    if (rec) {
      rec.status = "failed";
      rec.status_reason = reason;
      rec.updated_at = new Date().toISOString();
    }
    return;
  }

  await runTenantTx(env, orgId, "imports.mark_failed", async (client) => {
    await client.query(
      `UPDATE imports
       SET status = 'failed', status_reason = $3, updated_at = NOW()
       WHERE import_id = $1 AND org_id = $2;`,
      [importId, orgId, reason]
    );
  });
}

async function markImportRefused(
  env: Record<string, any> | undefined,
  orgId: string,
  importId: string,
  reason: string
): Promise<void> {
  if (!hasTenantDatabase(env)) {
    const rec = testImportStore.imports.get(`${orgId}:${importId}`);
    if (rec) {
      rec.status = "refused";
      rec.status_reason = reason;
      rec.updated_at = new Date().toISOString();
    }
    return;
  }

  await runTenantTx(env, orgId, "imports.mark_refused", async (client) => {
    await client.query(
      `UPDATE imports
       SET status = 'refused', status_reason = $3, updated_at = NOW()
       WHERE import_id = $1 AND org_id = $2;`,
      [importId, orgId, reason]
    );
  });
}

async function processSingleBatchMessage(
  msg: OrderImportBatchMessage,
  env: Record<string, any> | undefined
): Promise<void> {
  const { importId, tenant, rows } = msg;
  if (!importId || !tenant?.orgId || !tenant?.userId || !Array.isArray(rows)) {
    // Permanently malformed message — ack instead of infinite retry
    return;
  }

  const useNeon = hasTenantDatabase(env);

  // 1. Check import belongs to BOTH envelope.orgId and envelope.userId (prevents cross-tenant or user-impersonation tampering)
  if (!useNeon) {
    const rec = testImportStore.imports.get(`${tenant.orgId}:${importId}`);
    if (!rec || rec.org_id !== tenant.orgId || rec.user_id !== tenant.userId || rec.status === "refused") {
      return;
    }
  } else {
    const existing = await runTenantTx(env, tenant.orgId, "imports.verify_owner", async (client) => {
      const r = await client.query(
        "SELECT import_id, org_id, user_id, status FROM imports WHERE import_id = $1 AND org_id = $2;",
        [importId, tenant.orgId]
      );
      return r.rows[0] ?? null;
    });
    if (!existing || String(existing.user_id) !== tenant.userId || existing.status === "refused") {
      return;
    }
  }

  // 2. Re-check caller's live membership and role right before writing
  const auth = await verifyImportAuthority(env, tenant);
  if (!auth.authorized) {
    await markImportRefused(env, tenant.orgId, importId, auth.reason);
    return;
  }

  // 2b. Re-check company's live billing plan & status right before writing (Step 20)
  const billingCheck = await verifyBillingForBackgroundWork(env, tenant.orgId, {
    kind: "import",
    rowCount: rows.length,
  });
  if (!billingCheck.ok) {
    await markImportRefused(env, tenant.orgId, importId, billingCheck.reason);
    return;
  }

  // 3. Process rows idempotently inside tenant-scoped RLS transaction
  if (!useNeon) {
    const rec = testImportStore.imports.get(`${tenant.orgId}:${importId}`)!;
    const validCustomers = testImportStore.validCustomers.get(tenant.orgId) ?? new Set<string>();
    const validProducts = testImportStore.validProducts.get(tenant.orgId) ?? new Set<string>();

    for (const row of rows) {
      const validated = validateImportRow(row);
      const rowKey = `${tenant.orgId}:${importId}:${row.rowNumber}`;
      if (!validated.ok) {
        testImportStore.rows.set(rowKey, {
          row_number: row.rowNumber,
          status: "failed",
          order_id: null,
          error_reason: validated.reason,
        });
        continue;
      }

      const { customer_id, product_id, quantity, unit_price } = validated.parsed;
      if (!validCustomers.has(customer_id)) {
        testImportStore.rows.set(rowKey, {
          row_number: row.rowNumber,
          status: "failed",
          order_id: null,
          error_reason: `Customer '${customer_id}' not found for company '${tenant.orgId}'`,
        });
        continue;
      }
      if (!validProducts.has(product_id)) {
        testImportStore.rows.set(rowKey, {
          row_number: row.rowNumber,
          status: "failed",
          order_id: null,
          error_reason: `Product '${product_id}' not found for company '${tenant.orgId}'`,
        });
        continue;
      }

      const orderId = deterministicOrderId(importId, row.rowNumber);
      const orderKey = `${tenant.orgId}:${orderId}`;
      if (!testImportStore.orders.has(orderKey)) {
        testImportStore.orders.set(orderKey, {
          order_id: orderId,
          org_id: tenant.orgId,
          customer_id,
          product_id,
          quantity,
          unit_price,
        });
      }
      testImportStore.rows.set(rowKey, {
        row_number: row.rowNumber,
        status: "done",
        order_id: orderId,
        error_reason: null,
      });
    }

    recomputeTestImportCounts(rec);
    return;
  }

  await runTenantTx(env, tenant.orgId, "imports.process_batch", async (client) => {
    // Load valid tenant customers & products once per batch to minimize DB round trips
    const [custRes, prodRes] = await Promise.all([
      client.query("SELECT customer_id FROM customers WHERE org_id = $1;", [tenant.orgId]),
      client.query("SELECT product_id FROM products WHERE org_id = $1;", [tenant.orgId]),
    ]);
    const validCustomers = new Set(custRes.rows.map((r) => String(r.customer_id)));
    const validProducts = new Set(prodRes.rows.map((r) => String(r.product_id)));

    for (const row of rows) {
      const validated = validateImportRow(row);
      if (!validated.ok) {
        await client.query(
          `INSERT INTO import_rows (import_id, org_id, row_number, status, order_id, error_reason, processed_at)
           VALUES ($1, $2, $3, 'failed', NULL, $4, NOW())
           ON CONFLICT (import_id, org_id, row_number) DO UPDATE
             SET status = EXCLUDED.status, order_id = NULL, error_reason = EXCLUDED.error_reason, processed_at = NOW();`,
          [importId, tenant.orgId, row.rowNumber, validated.reason]
        );
        continue;
      }

      const { customer_id, product_id, quantity, unit_price, order_date } = validated.parsed;
      if (!validCustomers.has(customer_id)) {
        await client.query(
          `INSERT INTO import_rows (import_id, org_id, row_number, status, order_id, error_reason, processed_at)
           VALUES ($1, $2, $3, 'failed', NULL, $4, NOW())
           ON CONFLICT (import_id, org_id, row_number) DO UPDATE
             SET status = EXCLUDED.status, order_id = NULL, error_reason = EXCLUDED.error_reason, processed_at = NOW();`,
          [importId, tenant.orgId, row.rowNumber, `Customer '${customer_id}' not found for company '${tenant.orgId}'`]
        );
        continue;
      }

      if (!validProducts.has(product_id)) {
        await client.query(
          `INSERT INTO import_rows (import_id, org_id, row_number, status, order_id, error_reason, processed_at)
           VALUES ($1, $2, $3, 'failed', NULL, $4, NOW())
           ON CONFLICT (import_id, org_id, row_number) DO UPDATE
             SET status = EXCLUDED.status, order_id = NULL, error_reason = EXCLUDED.error_reason, processed_at = NOW();`,
          [importId, tenant.orgId, row.rowNumber, `Product '${product_id}' not found for company '${tenant.orgId}'`]
        );
        continue;
      }

      const orderId = deterministicOrderId(importId, row.rowNumber);
      const itemId = deterministicItemId(importId, row.rowNumber);

      await client.query(
        `INSERT INTO orders (order_id, org_id, customer_id, order_date)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (order_id, org_id) DO NOTHING;`,
        [orderId, tenant.orgId, customer_id, order_date]
      );
      await client.query(
        `INSERT INTO order_items (item_id, org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (item_id, org_id) DO NOTHING;`,
        [itemId, tenant.orgId, orderId, product_id, quantity, unit_price]
      );
      await client.query(
        `INSERT INTO import_rows (import_id, org_id, row_number, status, order_id, error_reason, processed_at)
         VALUES ($1, $2, $3, 'done', $4, NULL, NOW())
         ON CONFLICT (import_id, org_id, row_number) DO UPDATE
           SET status = 'done', order_id = EXCLUDED.order_id, error_reason = NULL, processed_at = NOW();`,
        [importId, tenant.orgId, row.rowNumber, orderId]
      );
    }

    await recomputeNeonImportCounts(client, importId, tenant.orgId);
  });
}

async function processDeadLetterMessage(
  msg: OrderImportBatchMessage,
  env: Record<string, any> | undefined
): Promise<void> {
  const { importId, tenant, rows } = msg;
  if (!importId || !tenant?.orgId || !Array.isArray(rows)) return;

  const dlqReason = "Moved to dead-letter queue after exhausting retries";

  if (!hasTenantDatabase(env)) {
    const rec = testImportStore.imports.get(`${tenant.orgId}:${importId}`);
    if (!rec || rec.status === "refused") return;

    for (const row of rows) {
      const key = `${tenant.orgId}:${importId}:${row.rowNumber}`;
      if (!testImportStore.rows.has(key)) {
        testImportStore.rows.set(key, {
          row_number: row.rowNumber,
          status: "failed",
          order_id: null,
          error_reason: dlqReason,
        });
      }
    }
    recomputeTestImportCounts(rec);
    return;
  }

  await runTenantTx(env, tenant.orgId, "imports.dlq", async (client) => {
    const existing = await client.query(
      "SELECT status FROM imports WHERE import_id = $1 AND org_id = $2;",
      [importId, tenant.orgId]
    );
    if (existing.rows.length === 0 || existing.rows[0].status === "refused") return;

    for (const row of rows) {
      await client.query(
        `INSERT INTO import_rows (import_id, org_id, row_number, status, order_id, error_reason, processed_at)
         VALUES ($1, $2, $3, 'failed', NULL, $4, NOW())
         ON CONFLICT (import_id, org_id, row_number) DO NOTHING;`,
        [importId, tenant.orgId, row.rowNumber, dlqReason]
      );
    }

    await recomputeNeonImportCounts(client, importId, tenant.orgId);
  });
}

function recomputeTestImportCounts(rec: ImportRecord): void {
  let done = 0;
  let failed = 0;
  for (const [k, row] of testImportStore.rows.entries()) {
    if (k.startsWith(`${rec.org_id}:${rec.import_id}:`)) {
      if (row.status === "done") done++;
      else failed++;
    }
  }
  rec.rows_done = done;
  rec.rows_failed = failed;
  if (rec.status !== "refused") {
    if (done + failed >= rec.total_rows) {
      rec.status = failed === 0 ? "completed" : done === 0 ? "failed" : "completed_with_errors";
    } else {
      rec.status = "processing";
    }
  }
  rec.updated_at = new Date().toISOString();
}

async function recomputeNeonImportCounts(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  importId: string,
  orgId: string
): Promise<void> {
  const countsRes = await client.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'done')::int AS done_count,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count
     FROM import_rows
     WHERE import_id = $1 AND org_id = $2;`,
    [importId, orgId]
  );
  const done = Number(countsRes.rows[0]?.done_count ?? 0);
  const failed = Number(countsRes.rows[0]?.failed_count ?? 0);

  await client.query(
    `UPDATE imports
     SET rows_done = $3::int,
         rows_failed = $4::int,
         status = CASE
           WHEN status = 'refused' THEN 'refused'
           WHEN ($3::int + $4::int) >= total_rows AND $4::int = 0 THEN 'completed'
           WHEN ($3::int + $4::int) >= total_rows AND $3::int = 0 THEN 'failed'
           WHEN ($3::int + $4::int) >= total_rows THEN 'completed_with_errors'
           ELSE 'processing'
         END,
         updated_at = NOW()
     WHERE import_id = $1 AND org_id = $2;`,
    [importId, orgId, done, failed]
  );
}

/**
 * Worker queue() entry point handling both the primary order-imports queue
 * and its dead-letter queue.
 *
 * Retry policy:
 * - Row validation errors, missing customer/product, cross-tenant mismatch,
 *   and revoked user authority are permanent -> recorded and acked (no retry).
 * - Unexpected database/network errors are transient -> message.retry() so
 *   Cloudflare retries up to max_retries (3) before moving to the DLQ.
 */
export async function handleOrderImportQueue(
  batch: MessageBatchLike<OrderImportBatchMessage>,
  env: Record<string, any>
): Promise<void> {
  const isDlq = batch.queue === IMPORT_DLQ_NAME || batch.queue.endsWith("-dlq");

  await withSpan(
    isDlq ? "queue.consume.order_imports_dlq" : "queue.consume.order_imports",
    {
      env,
      attributes: {
        queue: batch.queue,
        batch_size: batch.messages.length,
        is_dlq: isDlq,
      },
    },
    async () => {
      for (const message of batch.messages) {
        const msg = message.body;
        try {
          await withSpan(
            "queue.message.order_import",
            {
              env,
              orgId: msg?.tenant?.orgId,
              userId: msg?.tenant?.userId,
              requestId: msg?.tenant?.requestId,
              attributes: {
                queue: batch.queue,
                import_id: msg?.importId ?? "unknown",
                batch_index: msg?.batchIndex ?? -1,
                row_count: Array.isArray(msg?.rows) ? msg.rows.length : 0,
              },
            },
            async () => {
              if (isDlq) {
                await processDeadLetterMessage(msg, env);
              } else {
                await processSingleBatchMessage(msg, env);
              }
            }
          );
          message.ack();
        } catch (err) {
          logStructured(
            {
              level: "error",
              event: "queue.message.retry",
              org_id: msg?.tenant?.orgId,
              user_id: msg?.tenant?.userId,
              request_id: msg?.tenant?.requestId,
              outcome: "error",
              error_type: err instanceof Error ? err.name : "QueueError",
              detail: `Queue message ${message.id} on ${batch.queue} failed transiently`,
            },
            env
          );
          message.retry({ delaySeconds: 10 });
        }
      }
    }
  );
}
