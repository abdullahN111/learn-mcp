/**
 * Step 21 Capstone Bulk CSV Stock-Count / Price-List Importer (Cloudflare Queues)
 *
 * Queue: `learn-mcp-step-21-stock-imports` (+ DLQ `learn-mcp-step-21-stock-imports-dlq`).
 * Every queued message carries the verified `TenantEnvelope` and re-checks LIVE D1
 * membership + active company billing before touching Neon data.
 */
import { hasTenantDatabase, runTenantTransaction } from "./tenant-db.js";
import { verifyBillingForBackgroundWork } from "./billing.js";
import { testInvStore } from "./inventory-data.js";
import { withSpan } from "./observability.js";
import type { TenantEnvelope } from "./events.js";

export const STOCK_IMPORTS_QUEUE_NAME = "learn-mcp-step-21-stock-imports";
export const STOCK_IMPORTS_DLQ_NAME = "learn-mcp-step-21-stock-imports-dlq";

export interface CsvStockRow {
  rowNumber: number;
  sku: string;
  quantityDelta: number;
  unitCost?: number;
  reason: string;
}

export interface StockImportQueueMessage {
  importId: string;
  tenant: TenantEnvelope;
  rows: CsvStockRow[];
}

export interface QueueBindingLike<T> {
  send(message: T): Promise<void>;
}

export interface QueueMessageLike<T> {
  id: string;
  body: T;
  ack(): void;
  retry(): void;
}

export interface MessageBatchLike<T> {
  queue: string;
  messages: readonly QueueMessageLike<T>[];
}

export interface ImportJobRecord {
  import_id: string;
  org_id: string;
  user_id: string;
  status: "queued" | "completed" | "completed_with_errors" | "refused";
  total_rows: number;
  processed_rows: number;
  succeeded_rows: number;
  failed_rows: number;
  refusal_reason: string | null;
  failed_row_details: Array<{ row_number: number; sku: string; error: string }>;
  created_at: string;
}

export class InMemoryQueue<T> implements QueueBindingLike<T> {
  readonly sent: T[] = [];
  async send(message: T): Promise<void> {
    this.sent.push(message);
  }
  clear(): void {
    this.sent.length = 0;
  }
}

export class InMemoryStockImportStore {
  readonly jobs = new Map<string, ImportJobRecord>();
  clear(): void {
    this.jobs.clear();
  }
}

export const testStockImportStore = new InMemoryStockImportStore();
export function resetTestStockImports(): void {
  testStockImportStore.clear();
}

export function parseStockCsv(csv: string): CsvStockRow[] {
  const lines = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  const start = lines[0].toLowerCase().includes("sku") ? 1 : 0;
  const rows: CsvStockRow[] = [];
  for (let i = start; i < lines.length; i++) {
    const parts = lines[i].split(",").map((s) => s.trim());
    rows.push({
      rowNumber: i - start + 1,
      sku: parts[0] || "",
      quantityDelta: Number(parts[1]),
      unitCost: parts[2] ? Number(parts[2]) : undefined,
      reason: parts[3] || "Bulk CSV stock count import",
    });
  }
  return rows;
}

export async function createStockImportJob(
  env: Record<string, any> | undefined,
  tenant: TenantEnvelope,
  importId: string,
  totalRows: number
): Promise<ImportJobRecord> {
  const rec: ImportJobRecord = {
    import_id: importId,
    org_id: tenant.orgId,
    user_id: tenant.userId,
    status: "queued",
    total_rows: totalRows,
    processed_rows: 0,
    succeeded_rows: 0,
    failed_rows: 0,
    refusal_reason: null,
    failed_row_details: [],
    created_at: new Date().toISOString(),
  };
  if (!hasTenantDatabase(env)) {
    testStockImportStore.jobs.set(`${tenant.orgId}:${importId}`, rec);
    return rec;
  }
  await runTenantTransaction(env, tenant.orgId, "imports.create", async (client) => {
    await client.query(
      `INSERT INTO inv_import_jobs (org_id, import_id, user_id, status, total_rows)
       VALUES ($1, $2, $3, 'queued', $4) ON CONFLICT (org_id, import_id) DO NOTHING;`,
      [tenant.orgId, importId, tenant.userId, totalRows]
    );
  });
  return rec;
}

export async function getStockImportJob(
  env: Record<string, any> | undefined,
  orgId: string,
  importId: string
): Promise<ImportJobRecord | null> {
  if (!hasTenantDatabase(env)) {
    return testStockImportStore.jobs.get(`${orgId}:${importId}`) ?? null;
  }
  return runTenantTransaction(env, orgId, "imports.get", async (client) => {
    const res = await client.query(
      "SELECT * FROM inv_import_jobs WHERE org_id = $1 AND import_id = $2;",
      [orgId, importId]
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    const failRes = await client.query(
      "SELECT row_number, sku, error_message FROM inv_import_rows WHERE org_id = $1 AND import_id = $2 AND status = 'failed' ORDER BY row_number ASC LIMIT 25;",
      [orgId, importId]
    );
    return {
      import_id: String(r.import_id),
      org_id: String(r.org_id),
      user_id: String(r.user_id),
      status: r.status as ImportJobRecord["status"],
      total_rows: Number(r.total_rows),
      processed_rows: Number(r.processed_rows),
      succeeded_rows: Number(r.succeeded_rows),
      failed_rows: Number(r.failed_rows),
      refusal_reason: r.refusal_reason ? String(r.refusal_reason) : null,
      failed_row_details: failRes.rows.map((fr) => ({
        row_number: Number(fr.row_number),
        sku: String(fr.sku),
        error: String(fr.error_message || "Invalid row"),
      })),
      created_at: new Date(r.created_at).toISOString(),
    };
  });
}

export async function handleStockImportQueue(
  batch: MessageBatchLike<StockImportQueueMessage>,
  env: Record<string, any>
): Promise<void> {
  await withSpan(
    "queue.consume.stock_imports",
    { env, attributes: { queue: batch.queue, batch_size: batch.messages.length } },
    async () => {
      for (const msg of batch.messages) {
        const { importId, tenant, rows } = msg.body;
        // 1. Re-check active company billing & row limit at runtime
        const billingCheck = await verifyBillingForBackgroundWork(env, tenant.orgId, {
          kind: "import",
          rowCount: rows.length,
        });
        if (!billingCheck.ok) {
          await markImportRefused(env, tenant.orgId, importId, billingCheck.reason);
          msg.ack();
          continue;
        }
        // 2. Re-check live D1 membership & role (must not be viewer/removed)
        if (env?.DB) {
          const member = await env.DB.prepare(
            "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
          )
            .bind(tenant.userId, tenant.orgId)
            .first();
          const liveRole = String(member?.role || "").toLowerCase();
          if (!member || liveRole === "viewer" || !liveRole) {
            await markImportRefused(
              env,
              tenant.orgId,
              importId,
              `Refused: user '${tenant.userId}' no longer has write authority in '${tenant.orgId}'.`
            );
            msg.ack();
            continue;
          }
        }

        let succeeded = 0;
        let failed = 0;
        const failedDetails: Array<{ row_number: number; sku: string; error: string }> = [];

        if (!hasTenantDatabase(env)) {
          for (const row of rows) {
            const prod = testInvStore.products.get(`${tenant.orgId}:${row.sku}`);
            if (!prod) {
              failed++;
              failedDetails.push({ row_number: row.rowNumber, sku: row.sku, error: `SKU '${row.sku}' not found for company '${tenant.orgId}'.` });
              continue;
            }
            if (!Number.isInteger(row.quantityDelta) || row.quantityDelta === 0) {
              failed++;
              failedDetails.push({ row_number: row.rowNumber, sku: row.sku, error: "quantity_delta must be a non-zero integer." });
              continue;
            }
            const movId = `mov_imp_${importId}_r${row.rowNumber}`;
            if (!testInvStore.movements.some((m) => m.org_id === tenant.orgId && m.movement_id === movId)) {
              testInvStore.movements.push({
                movement_id: movId,
                org_id: tenant.orgId,
                sku: row.sku,
                movement_type: "adjustment",
                quantity_delta: row.quantityDelta,
                reason: row.reason,
                reference_id: importId,
                created_by: tenant.userId,
                created_at: new Date().toISOString(),
              });
              if (typeof row.unitCost === "number" && Number.isFinite(row.unitCost) && row.unitCost >= 0) {
                prod.unit_cost = row.unitCost;
              }
            }
            succeeded++;
          }
          const job = testStockImportStore.jobs.get(`${tenant.orgId}:${importId}`);
          if (job) {
            job.processed_rows = rows.length;
            job.succeeded_rows = succeeded;
            job.failed_rows = failed;
            job.failed_row_details = failedDetails;
            job.status = failed > 0 ? "completed_with_errors" : "completed";
          }
          msg.ack();
          continue;
        }

        await runTenantTransaction(env, tenant.orgId, "imports.process_batch", async (client) => {
          for (const row of rows) {
            const pCheck = await client.query(
              "SELECT sku FROM inv_products WHERE org_id = $1 AND sku = $2;",
              [tenant.orgId, row.sku]
            );
            if (pCheck.rows.length === 0) {
              failed++;
              await client.query(
                `INSERT INTO inv_import_rows (org_id, import_id, row_number, sku, status, error_message)
                 VALUES ($1, $2, $3, $4, 'failed', $5) ON CONFLICT DO NOTHING;`,
                [tenant.orgId, importId, row.rowNumber, row.sku, `SKU '${row.sku}' not found for company.`]
              );
              continue;
            }
            if (!Number.isInteger(row.quantityDelta) || row.quantityDelta === 0) {
              failed++;
              await client.query(
                `INSERT INTO inv_import_rows (org_id, import_id, row_number, sku, status, error_message)
                 VALUES ($1, $2, $3, $4, 'failed', 'quantity_delta must be a non-zero integer.') ON CONFLICT DO NOTHING;`,
                [tenant.orgId, importId, row.rowNumber, row.sku]
              );
              continue;
            }
            const movId = `mov_imp_${importId}_r${row.rowNumber}`;
            await client.query(
              `INSERT INTO inv_stock_movements (org_id, movement_id, sku, movement_type, quantity_delta, reason, reference_id, created_by)
               VALUES ($1, $2, $3, 'adjustment', $4, $5, $6, $7) ON CONFLICT (org_id, movement_id) DO NOTHING;`,
              [tenant.orgId, movId, row.sku, row.quantityDelta, row.reason, importId, tenant.userId]
            );
            if (typeof row.unitCost === "number" && Number.isFinite(row.unitCost) && row.unitCost >= 0) {
              await client.query(
                "UPDATE inv_products SET unit_cost = $3 WHERE org_id = $1 AND sku = $2;",
                [tenant.orgId, row.sku, row.unitCost]
              );
            }
            await client.query(
              `INSERT INTO inv_import_rows (org_id, import_id, row_number, sku, status)
               VALUES ($1, $2, $3, $4, 'succeeded') ON CONFLICT DO NOTHING;`,
              [tenant.orgId, importId, row.rowNumber, row.sku]
            );
            succeeded++;
          }
          await client.query(
            `UPDATE inv_import_jobs
             SET processed_rows = $3, succeeded_rows = $4, failed_rows = $5,
                 status = CASE WHEN $5 > 0 THEN 'completed_with_errors' ELSE 'completed' END,
                 updated_at = NOW()
             WHERE org_id = $1 AND import_id = $2;`,
            [tenant.orgId, importId, rows.length, succeeded, failed]
          );
        });
        msg.ack();
      }
    }
  );
}

async function markImportRefused(
  env: Record<string, any> | undefined,
  orgId: string,
  importId: string,
  reason: string
): Promise<void> {
  if (!hasTenantDatabase(env)) {
    const job = testStockImportStore.jobs.get(`${orgId}:${importId}`);
    if (job) {
      job.status = "refused";
      job.refusal_reason = reason;
    }
    return;
  }
  await runTenantTransaction(env, orgId, "imports.refuse", async (client) => {
    await client.query(
      "UPDATE inv_import_jobs SET status = 'refused', refusal_reason = $3, updated_at = NOW() WHERE org_id = $1 AND import_id = $2;",
      [orgId, importId, reason]
    );
  });
}
