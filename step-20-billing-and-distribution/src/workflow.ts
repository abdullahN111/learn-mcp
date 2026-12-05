import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { hasTenantDatabase, runTenantTransaction } from "./tenant-db.js";
import { withSpan } from "./observability.js";
import { verifyBillingForBackgroundWork } from "./billing.js";
import type { TenantEnvelope } from "./imports.js";

export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-20-generate-sales-report";
export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const LARGE_REPORT_CONFIRM_EVENT_TYPE = "large-report-confirmation";
export const REPORT_PAGE_SIZE = 100;
export const MAX_REPORT_PAGES = 100;
export const DEFAULT_APPROVAL_TIMEOUT = "24 hours";
export const DEFAULT_TASK_TTL_MS = 86_400_000; // 24 hours
export const DEFAULT_POLL_INTERVAL_MS = 2000;

const ALLOWED_STARTER_ROLES = new Set(["admin", "member"]);

export type ReportStatus =
  | "queued"
  | "input_required"
  | "reading_orders"
  | "computing_summaries"
  | "saving_report"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "cancelled"
  | "timed_out"
  | "failed";

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface LargeReportElicitation {
  kind: "large_report_confirmation";
  message: string;
  scope: {
    year: number;
    months: number;
    start_date: string;
    end_date: string;
  };
  requestedSchema: {
    type: "object";
    properties: {
      confirm: {
        type: "boolean";
        title: string;
        description: string;
      };
    };
    required: ["confirm"];
  };
}

export interface SalesReportWorkflowParams {
  reportId: string;
  year: number;
  months: number;
  tenant: TenantEnvelope;
  approvalTimeout?: string;
  ttlMs?: number;
}

export interface LargeReportConfirmEventPayload {
  orgId: string;
  userId: string;
  confirmed: boolean;
  action: "accept" | "decline" | "cancel";
  respondedAt: string;
}

export interface ReportApprovalEventPayload {
  orgId: string;
  approverUserId: string;
  approvedAt: string;
  decision: "approve" | "reject";
  note?: string;
}

export interface ReportOrderLine {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  product_id: string;
  product_name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface MonthlySummary {
  month: string;
  order_count: number;
  units: number;
  revenue: number;
}

export interface ProductSummary {
  product_id: string;
  product_name: string;
  units: number;
  revenue: number;
}

export interface CustomerSummary {
  customer_id: string;
  customer_name: string;
  order_count: number;
  revenue: number;
}

export interface SalesReportSummary {
  year: number;
  months: number;
  pages_read: number;
  truncated: boolean;
  total_orders: number;
  total_line_items: number;
  total_units: number;
  total_revenue: number;
  by_month: MonthlySummary[];
  by_product: ProductSummary[];
  by_customer: CustomerSummary[];
  generated_at: string;
}

export interface ReportRecord {
  report_id: string;
  org_id: string;
  user_id: string;
  report_year: number;
  report_months: number;
  status: ReportStatus;
  current_step: string;
  progress_current: number;
  progress_total: number;
  task_ttl_ms: number;
  elicitation_json: LargeReportElicitation | null;
  order_count: number;
  total_revenue: number;
  summary_json: SalesReportSummary | null;
  error_message: string | null;
  refusal_reason: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  published_at: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface McpTaskObject {
  taskId: string;
  status: McpTaskStatus;
  ttl: number | null;
  createdAt: string;
  lastUpdatedAt: string;
  pollInterval?: number;
  statusMessage?: string;
  progress?: {
    current: number;
    total: number;
    step: string;
  };
  inputRequired?: LargeReportElicitation;
  result?: SalesReportSummary;
  _meta?: Record<string, unknown>;
}

export interface WorkflowInstanceHandleLike {
  id: string;
  status(): Promise<{
    status: string;
    error?: { name?: string; message: string };
    output?: unknown;
  }>;
  sendEvent(event: { type: string; payload: unknown }): Promise<void>;
  terminate(): Promise<void>;
}

export interface WorkflowBindingLike<P = SalesReportWorkflowParams> {
  create(options?: { id?: string; params?: P }): Promise<WorkflowInstanceHandleLike>;
  get(id: string): Promise<WorkflowInstanceHandleLike>;
}

export function isTerminalReportStatus(status: ReportStatus): boolean {
  return (
    status === "published" ||
    status === "refused" ||
    status === "cancelled" ||
    status === "timed_out" ||
    status === "failed"
  );
}

export function isTerminalMcpTaskStatus(status: McpTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function computeDateWindow(year: number, months: number): { startIso: string; endIso: string } {
  const start = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, months, 1, 0, 0, 0, 0));
  return {
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}

export function buildLargeReportElicitation(year: number, months: number): LargeReportElicitation {
  const { startIso, endIso } = computeDateWindow(year, months);
  return {
    kind: "large_report_confirmation",
    message:
      `This report covers ${months} months of sales orders (${startIso.slice(0, 10)} to ${endIso.slice(0, 10)}), ` +
      `which exceeds the 12-month standard window and may scan multiple pages of Neon orders. Confirm to continue running this task?`,
    scope: {
      year,
      months,
      start_date: startIso.slice(0, 10),
      end_date: endIso.slice(0, 10),
    },
    requestedSchema: {
      type: "object",
      properties: {
        confirm: {
          type: "boolean",
          title: "Confirm large multi-year sales report",
          description: `Set true to continue scanning ${months} months of company orders, or false to cancel the task.`,
        },
      },
      required: ["confirm"],
    },
  };
}

export function mapReportToMcpTask(
  report: ReportRecord,
  workflowStatus?: string | null,
  workflowError?: string | null
): McpTaskObject {
  let taskStatus: McpTaskStatus = "working";

  if (report.status === "published") {
    taskStatus = "completed";
  } else if (report.status === "cancelled" || workflowStatus === "terminated") {
    taskStatus = "cancelled";
  } else if (
    report.status === "refused" ||
    report.status === "timed_out" ||
    report.status === "failed" ||
    (workflowStatus === "errored" && !isTerminalReportStatus(report.status))
  ) {
    taskStatus = "failed";
  } else if (report.status === "input_required") {
    taskStatus = "input_required";
  } else {
    taskStatus = "working";
  }

  let statusMessage = `Running step '${report.current_step}' (${report.progress_current}/${report.progress_total}).`;
  if (taskStatus === "input_required" && report.elicitation_json) {
    statusMessage = report.elicitation_json.message;
  } else if (report.status === "awaiting_approval") {
    statusMessage = `Draft report ready (${report.order_count} orders, $${report.total_revenue.toFixed(
      2
    )}). Waiting for a company admin to approve publication via approve_report.`;
  } else if (taskStatus === "completed") {
    statusMessage = `Published sales report for ${report.report_year} (${report.report_months} months): ${report.order_count} orders totaling $${report.total_revenue.toFixed(
      2
    )}.`;
  } else if (taskStatus === "cancelled") {
    statusMessage = report.refusal_reason || "Task was cancelled and its Workflow instance was terminated.";
  } else if (taskStatus === "failed") {
    statusMessage = report.refusal_reason || report.error_message || workflowError || "Task failed.";
  }

  const task: McpTaskObject = {
    taskId: report.report_id,
    status: taskStatus,
    ttl: report.task_ttl_ms ?? DEFAULT_TASK_TTL_MS,
    createdAt: report.created_at,
    lastUpdatedAt: report.updated_at,
    statusMessage,
    progress: {
      current: report.progress_current,
      total: report.progress_total,
      step: report.current_step,
    },
    _meta: {
      orgId: report.org_id,
      reportStatus: report.status,
      workflowStatus: workflowStatus ?? null,
      year: report.report_year,
      months: report.report_months,
    },
  };

  if (!isTerminalMcpTaskStatus(taskStatus)) {
    task.pollInterval = DEFAULT_POLL_INTERVAL_MS;
  }
  if (taskStatus === "input_required" && report.elicitation_json) {
    task.inputRequired = report.elicitation_json;
  }
  if (taskStatus === "completed" && report.summary_json) {
    task.result = report.summary_json;
  }

  return task;
}

// ---------------------------------------------------------------------------
// In-Memory Test Harness (used ONLY when DATABASE_URL / SALES_REPORT_WORKFLOW
// are absent in local Node Vitest unit tests)
// ---------------------------------------------------------------------------
export class InMemoryReportStore {
  readonly reports = new Map<string, ReportRecord>(); // key: `${orgId}:${reportId}`
  readonly orders = new Map<string, ReportOrderLine[]>(); // key: orgId

  constructor() {
    this.seedDefaults();
  }

  seedDefaults(): void {
    this.orders.set("org_acme", [
      {
        order_id: "ord_acme_2026_01",
        order_date: "2026-01-15T10:00:00.000Z",
        customer_id: "cust_acme_northwind",
        customer_name: "Northwind Retail",
        product_id: "prod_mouse",
        product_name: "Wireless Mouse",
        quantity: 10,
        unit_price: 29.99,
        line_total: 299.9,
      },
      {
        order_id: "ord_acme_2026_02",
        order_date: "2026-02-20T14:30:00.000Z",
        customer_id: "cust_acme_ridgeway",
        customer_name: "Ridgeway Supply",
        product_id: "prod_keyboard",
        product_name: "Mechanical Keyboard",
        quantity: 5,
        unit_price: 89.99,
        line_total: 449.95,
      },
      {
        order_id: "ord_acme_2026_03",
        order_date: "2026-03-08T09:15:00.000Z",
        customer_id: "cust_acme_northwind",
        customer_name: "Northwind Retail",
        product_id: "prod_headphones",
        product_name: "Studio Headphones",
        quantity: 3,
        unit_price: 149.99,
        line_total: 449.97,
      },
      {
        order_id: "ord_acme_2027_01",
        order_date: "2027-02-12T10:00:00.000Z",
        customer_id: "cust_acme_harbor",
        customer_name: "Harbor Office",
        product_id: "prod_mouse",
        product_name: "Wireless Mouse",
        quantity: 4,
        unit_price: 29.99,
        line_total: 119.96,
      },
    ]);
    this.orders.set("org_enterprise", [
      {
        order_id: "ord_ent_2026_01",
        order_date: "2026-02-10T11:00:00.000Z",
        customer_id: "cust_ent_apex",
        customer_name: "Apex Logistics",
        product_id: "prod_headphones",
        product_name: "Studio Headphones",
        quantity: 20,
        unit_price: 149.99,
        line_total: 2999.8,
      },
    ]);
  }

  clear(): void {
    this.reports.clear();
    this.orders.clear();
    this.seedDefaults();
  }
}

export const testReportStore = new InMemoryReportStore();

async function runTenantTx<T>(
  env: Record<string, any> | undefined,
  orgId: string,
  operation: string,
  fn: (client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }) => Promise<T>
): Promise<T> {
  return runTenantTransaction(env, orgId, operation, fn);
}

// ---------------------------------------------------------------------------
// Runtime Authority Re-Checks against D1 (starter membership + approver admin)
// ---------------------------------------------------------------------------
export async function verifyStarterAuthority(
  env: Record<string, any> | undefined,
  orgId: string,
  userId: string
): Promise<{ authorized: true; role: string } | { authorized: false; reason: string }> {
  if (!env?.DB) {
    if (hasTenantDatabase(env)) {
      return {
        authorized: false,
        reason: "Refused: auth database (DB) binding is missing; cannot verify starter authority.",
      };
    }
    return { authorized: true, role: "admin" };
  }
  const member = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
  )
    .bind(userId, orgId)
    .first();

  if (!member || member.organizationId !== orgId) {
    return {
      authorized: false,
      reason: `Refused: starter '${userId}' is no longer a member of company '${orgId}'.`,
    };
  }

  const role = String(member.role || "").toLowerCase();
  if (!ALLOWED_STARTER_ROLES.has(role)) {
    return {
      authorized: false,
      reason: `Refused: starter '${userId}' role '${role || "none"}' is not permitted to run sales reports.`,
    };
  }

  return { authorized: true, role };
}

export async function verifyApproverAdminAuthority(
  env: Record<string, any> | undefined,
  orgId: string,
  approverUserId: string
): Promise<{ authorized: true; role: string } | { authorized: false; reason: string }> {
  if (!env?.DB) {
    if (hasTenantDatabase(env)) {
      return {
        authorized: false,
        reason: "Refused: auth database (DB) binding is missing; cannot verify approver authority.",
      };
    }
    return { authorized: true, role: "admin" };
  }
  const member = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
  )
    .bind(approverUserId, orgId)
    .first();

  if (!member || member.organizationId !== orgId) {
    return {
      authorized: false,
      reason: `Refused: approver '${approverUserId}' is no longer a member of company '${orgId}'.`,
    };
  }

  const role = String(member.role || "").toLowerCase();
  if (role !== "admin") {
    return {
      authorized: false,
      reason: `Refused: approver '${approverUserId}' role is '${role || "none"}' (must be 'admin' at publish time).`,
    };
  }

  return { authorized: true, role };
}

// ---------------------------------------------------------------------------
// Report / Task Store Operations (Neon RLS in production, InMemory in tests)
// ---------------------------------------------------------------------------
function mapNeonReportRow(r: any): ReportRecord {
  let summary: SalesReportSummary | null = null;
  if (r.summary_json) {
    summary = typeof r.summary_json === "string" ? JSON.parse(r.summary_json) : r.summary_json;
  }
  let elicitation: LargeReportElicitation | null = null;
  if (r.elicitation_json) {
    elicitation =
      typeof r.elicitation_json === "string" ? JSON.parse(r.elicitation_json) : r.elicitation_json;
  }
  return {
    report_id: String(r.report_id),
    org_id: String(r.org_id),
    user_id: String(r.user_id),
    report_year: Number(r.report_year),
    report_months: Number(r.report_months ?? 12),
    status: r.status as ReportStatus,
    current_step: String(r.current_step),
    progress_current: Number(r.progress_current ?? 0),
    progress_total: Number(r.progress_total ?? 5),
    task_ttl_ms: Number(r.task_ttl_ms ?? DEFAULT_TASK_TTL_MS),
    elicitation_json: elicitation,
    order_count: Number(r.order_count ?? 0),
    total_revenue: Number(r.total_revenue ?? 0),
    summary_json: summary,
    error_message: r.error_message ? String(r.error_message) : null,
    refusal_reason: r.refusal_reason ? String(r.refusal_reason) : null,
    confirmed_by: r.confirmed_by ? String(r.confirmed_by) : null,
    confirmed_at: r.confirmed_at ? new Date(r.confirmed_at).toISOString() : null,
    approved_by: r.approved_by ? String(r.approved_by) : null,
    approved_at: r.approved_at ? new Date(r.approved_at).toISOString() : null,
    published_at: r.published_at ? new Date(r.published_at).toISOString() : null,
    cancelled_by: r.cancelled_by ? String(r.cancelled_by) : null,
    cancelled_at: r.cancelled_at ? new Date(r.cancelled_at).toISOString() : null,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
  };
}

export async function createReportRecord(
  env: Record<string, any> | undefined,
  tenant: TenantEnvelope,
  reportId: string,
  year: number,
  months = 12,
  ttlMs = DEFAULT_TASK_TTL_MS
): Promise<ReportRecord> {
  const nowIso = new Date().toISOString();
  const progressTotal = months > 12 ? 6 : 5;

  if (!hasTenantDatabase(env)) {
    const rec: ReportRecord = {
      report_id: reportId,
      org_id: tenant.orgId,
      user_id: tenant.userId,
      report_year: year,
      report_months: months,
      status: "queued",
      current_step: "queued",
      progress_current: 0,
      progress_total: progressTotal,
      task_ttl_ms: ttlMs,
      elicitation_json: null,
      order_count: 0,
      total_revenue: 0,
      summary_json: null,
      error_message: null,
      refusal_reason: null,
      confirmed_by: null,
      confirmed_at: null,
      approved_by: null,
      approved_at: null,
      published_at: null,
      cancelled_by: null,
      cancelled_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    testReportStore.reports.set(`${tenant.orgId}:${reportId}`, rec);
    return rec;
  }

  return runTenantTx(env, tenant.orgId, "reports.create", async (client) => {
    const res = await client.query(
      `INSERT INTO reports (
         report_id, org_id, user_id, report_year, report_months,
         status, current_step, progress_current, progress_total, task_ttl_ms,
         created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, 'queued', 'queued', 0, $6, $7, NOW(), NOW())
       ON CONFLICT (report_id, org_id) DO NOTHING
       RETURNING *;`,
      [reportId, tenant.orgId, tenant.userId, year, months, progressTotal, ttlMs]
    );
    if (res.rows.length > 0) return mapNeonReportRow(res.rows[0]);
    const existing = await client.query(
      "SELECT * FROM reports WHERE report_id = $1 AND org_id = $2;",
      [reportId, tenant.orgId]
    );
    return mapNeonReportRow(existing.rows[0]);
  });
}

export async function getReportForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  reportId: string
): Promise<ReportRecord | null> {
  if (!hasTenantDatabase(env)) {
    const rec = testReportStore.reports.get(`${orgId}:${reportId}`);
    return rec ? structuredClone(rec) : null;
  }

  return runTenantTx(env, orgId, "reports.get", async (client) => {
    const res = await client.query(
      "SELECT * FROM reports WHERE report_id = $1 AND org_id = $2;",
      [reportId, orgId]
    );
    if (res.rows.length === 0) return null;
    return mapNeonReportRow(res.rows[0]);
  });
}

export async function listReportsForOrg(
  env: Record<string, any> | undefined,
  orgId: string,
  cursor?: string,
  limit = 20
): Promise<{ reports: ReportRecord[]; nextCursor?: string }> {
  const offset = cursor ? Math.max(0, Number.parseInt(cursor, 10) || 0) : 0;

  if (!hasTenantDatabase(env)) {
    const all = [...testReportStore.reports.values()]
      .filter((r) => r.org_id === orgId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.report_id.localeCompare(a.report_id));
    const slice = all.slice(offset, offset + limit + 1);
    const hasMore = slice.length > limit;
    return {
      reports: (hasMore ? slice.slice(0, limit) : slice).map((r) => structuredClone(r)),
      ...(hasMore ? { nextCursor: String(offset + limit) } : {}),
    };
  }

  return runTenantTx(env, orgId, "reports.list", async (client) => {
    const res = await client.query(
      `SELECT * FROM reports
       WHERE org_id = $1
       ORDER BY created_at DESC, report_id DESC
       LIMIT $2 OFFSET $3;`,
      [orgId, limit + 1, offset]
    );
    const hasMore = res.rows.length > limit;
    const raw = hasMore ? res.rows.slice(0, limit) : res.rows;
    return {
      reports: raw.map(mapNeonReportRow),
      ...(hasMore ? { nextCursor: String(offset + limit) } : {}),
    };
  });
}

async function updateReportProgress(
  env: Record<string, any> | undefined,
  orgId: string,
  reportId: string,
  patch: {
    status: ReportStatus;
    current_step: string;
    progress_current?: number;
    elicitation_json?: LargeReportElicitation | null;
    order_count?: number;
    total_revenue?: number;
    summary_json?: SalesReportSummary | null;
    error_message?: string | null;
    refusal_reason?: string | null;
    confirmed_by?: string | null;
    confirmed_at?: string | null;
    approved_by?: string | null;
    approved_at?: string | null;
    cancelled_by?: string | null;
    markCancelled?: boolean;
    markPublished?: boolean;
  }
): Promise<void> {
  if (!hasTenantDatabase(env)) {
    const rec = testReportStore.reports.get(`${orgId}:${reportId}`);
    if (!rec) return;
    rec.status = patch.status;
    rec.current_step = patch.current_step;
    if (patch.progress_current !== undefined) rec.progress_current = patch.progress_current;
    if (patch.elicitation_json !== undefined) rec.elicitation_json = patch.elicitation_json;
    if (patch.order_count !== undefined) rec.order_count = patch.order_count;
    if (patch.total_revenue !== undefined) rec.total_revenue = patch.total_revenue;
    if (patch.summary_json !== undefined) rec.summary_json = patch.summary_json;
    if (patch.error_message !== undefined) rec.error_message = patch.error_message;
    if (patch.refusal_reason !== undefined) rec.refusal_reason = patch.refusal_reason;
    if (patch.confirmed_by !== undefined) rec.confirmed_by = patch.confirmed_by;
    if (patch.confirmed_at !== undefined) rec.confirmed_at = patch.confirmed_at;
    if (patch.approved_by !== undefined) rec.approved_by = patch.approved_by;
    if (patch.approved_at !== undefined) rec.approved_at = patch.approved_at;
    if (patch.cancelled_by !== undefined) rec.cancelled_by = patch.cancelled_by;
    if (patch.markCancelled && !rec.cancelled_at) {
      rec.cancelled_at = new Date().toISOString();
    }
    if (patch.markPublished && !rec.published_at) {
      rec.published_at = new Date().toISOString();
    }
    rec.updated_at = new Date().toISOString();
    return;
  }

  await runTenantTx(env, orgId, "reports.update_progress", async (client) => {
    await client.query(
      `UPDATE reports
       SET status = $3,
           current_step = $4,
           progress_current = COALESCE($5::int, progress_current),
           elicitation_json = CASE WHEN $6::boolean THEN $7::jsonb ELSE elicitation_json END,
           order_count = COALESCE($8::int, order_count),
           total_revenue = COALESCE($9::numeric, total_revenue),
           summary_json = COALESCE($10::jsonb, summary_json),
           error_message = CASE WHEN $11::boolean THEN $12::text ELSE error_message END,
           refusal_reason = CASE WHEN $13::boolean THEN $14::text ELSE refusal_reason END,
           confirmed_by = COALESCE($15::text, confirmed_by),
           confirmed_at = COALESCE($16::timestamptz, confirmed_at),
           approved_by = COALESCE($17::text, approved_by),
           approved_at = COALESCE($18::timestamptz, approved_at),
           cancelled_by = COALESCE($19::text, cancelled_by),
           cancelled_at = CASE WHEN $20::boolean THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
           published_at = CASE WHEN $21::boolean THEN COALESCE(published_at, NOW()) ELSE published_at END,
           updated_at = NOW()
       WHERE report_id = $1 AND org_id = $2;`,
      [
        reportId,
        orgId,
        patch.status,
        patch.current_step,
        patch.progress_current ?? null,
        patch.elicitation_json !== undefined,
        patch.elicitation_json ? JSON.stringify(patch.elicitation_json) : null,
        patch.order_count ?? null,
        patch.total_revenue ?? null,
        patch.summary_json ? JSON.stringify(patch.summary_json) : null,
        patch.error_message !== undefined,
        patch.error_message ?? null,
        patch.refusal_reason !== undefined,
        patch.refusal_reason ?? null,
        patch.confirmed_by ?? null,
        patch.confirmed_at ?? null,
        patch.approved_by ?? null,
        patch.approved_at ?? null,
        patch.cancelled_by ?? null,
        Boolean(patch.markCancelled),
        Boolean(patch.markPublished),
      ]
    );
  });
}

export async function markReportFailed(
  env: Record<string, any> | undefined,
  orgId: string,
  reportId: string,
  reason: string
): Promise<void> {
  await updateReportProgress(env, orgId, reportId, {
    status: "failed",
    current_step: "failed",
    elicitation_json: null,
    error_message: reason,
  });
}

export async function markReportCancelled(
  env: Record<string, any> | undefined,
  orgId: string,
  reportId: string,
  cancelledBy: string,
  reason: string
): Promise<void> {
  await updateReportProgress(env, orgId, reportId, {
    status: "cancelled",
    current_step: "cancelled",
    elicitation_json: null,
    refusal_reason: reason,
    cancelled_by: cancelledBy,
    markCancelled: true,
  });
}

export async function readOrdersPageForWindow(
  env: Record<string, any> | undefined,
  orgId: string,
  year: number,
  months: number,
  pageIndex: number,
  pageSize = REPORT_PAGE_SIZE
): Promise<{ rows: ReportOrderLine[]; hasMore: boolean }> {
  const { startIso, endIso } = computeDateWindow(year, months);
  const offset = pageIndex * pageSize;

  if (!hasTenantDatabase(env)) {
    const all = (testReportStore.orders.get(orgId) ?? [])
      .filter((r) => r.order_date >= startIso && r.order_date < endIso)
      .sort((a, b) => a.order_date.localeCompare(b.order_date) || a.order_id.localeCompare(b.order_id));
    const slice = all.slice(offset, offset + pageSize + 1);
    const hasMore = slice.length > pageSize;
    return { rows: hasMore ? slice.slice(0, pageSize) : slice, hasMore };
  }

  return runTenantTx(env, orgId, "reports.read_orders_page", async (client) => {
    const res = await client.query(
      `SELECT o.order_id,
              o.order_date,
              o.customer_id,
              COALESCE(c.name, o.customer_id) AS customer_name,
              oi.product_id,
              COALESCE(p.name, oi.product_id) AS product_name,
              oi.quantity::int AS quantity,
              oi.unit_price::float8 AS unit_price,
              (oi.quantity * oi.unit_price)::float8 AS line_total
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.order_id AND oi.org_id = o.org_id
       LEFT JOIN customers c ON c.customer_id = o.customer_id AND c.org_id = o.org_id
       LEFT JOIN products p ON p.product_id = oi.product_id AND p.org_id = o.org_id
       WHERE o.org_id = $1
         AND o.order_date >= $2::timestamptz
         AND o.order_date < $3::timestamptz
       ORDER BY o.order_date ASC, o.order_id ASC, oi.item_id ASC
       LIMIT $4 OFFSET $5;`,
      [orgId, startIso, endIso, pageSize + 1, offset]
    );
    const hasMore = res.rows.length > pageSize;
    const rawRows = hasMore ? res.rows.slice(0, pageSize) : res.rows;
    const rows: ReportOrderLine[] = rawRows.map((r) => ({
      order_id: String(r.order_id),
      order_date: new Date(r.order_date).toISOString(),
      customer_id: String(r.customer_id),
      customer_name: String(r.customer_name),
      product_id: String(r.product_id),
      product_name: String(r.product_name),
      quantity: Number(r.quantity),
      unit_price: Number(r.unit_price),
      line_total: Number(Number(r.line_total).toFixed(2)),
    }));
    return { rows, hasMore };
  });
}

// ---------------------------------------------------------------------------
// Deterministic Summary Computation (pure & idempotent)
// ---------------------------------------------------------------------------
export function computeSalesSummaries(
  year: number,
  months: number,
  pagesRead: number,
  lines: ReportOrderLine[],
  generatedAtIso: string,
  truncated = false
): SalesReportSummary {
  const uniqueOrders = new Set<string>();
  const monthMap = new Map<string, { orders: Set<string>; units: number; revenue: number }>();
  const productMap = new Map<string, { product_name: string; units: number; revenue: number }>();
  const customerMap = new Map<string, { customer_name: string; orders: Set<string>; revenue: number }>();

  let totalUnits = 0;
  let totalRevenue = 0;

  for (const line of lines) {
    uniqueOrders.add(line.order_id);
    totalUnits += line.quantity;
    totalRevenue += line.line_total;

    const month = line.order_date.slice(0, 7);
    const m = monthMap.get(month) ?? { orders: new Set<string>(), units: 0, revenue: 0 };
    m.orders.add(line.order_id);
    m.units += line.quantity;
    m.revenue += line.line_total;
    monthMap.set(month, m);

    const p = productMap.get(line.product_id) ?? {
      product_name: line.product_name,
      units: 0,
      revenue: 0,
    };
    p.units += line.quantity;
    p.revenue += line.line_total;
    productMap.set(line.product_id, p);

    const c = customerMap.get(line.customer_id) ?? {
      customer_name: line.customer_name,
      orders: new Set<string>(),
      revenue: 0,
    };
    c.orders.add(line.order_id);
    c.revenue += line.line_total;
    customerMap.set(line.customer_id, c);
  }

  const by_month: MonthlySummary[] = [...monthMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => ({
      month,
      order_count: v.orders.size,
      units: v.units,
      revenue: Number(v.revenue.toFixed(2)),
    }));

  const by_product: ProductSummary[] = [...productMap.entries()]
    .map(([product_id, v]) => ({
      product_id,
      product_name: v.product_name,
      units: v.units,
      revenue: Number(v.revenue.toFixed(2)),
    }))
    .sort((a, b) => b.revenue - a.revenue || a.product_id.localeCompare(b.product_id));

  const by_customer: CustomerSummary[] = [...customerMap.entries()]
    .map(([customer_id, v]) => ({
      customer_id,
      customer_name: v.customer_name,
      order_count: v.orders.size,
      revenue: Number(v.revenue.toFixed(2)),
    }))
    .sort((a, b) => b.revenue - a.revenue || a.customer_id.localeCompare(b.customer_id));

  return {
    year,
    months,
    pages_read: pagesRead,
    truncated,
    total_orders: uniqueOrders.size,
    total_line_items: lines.length,
    total_units: totalUnits,
    total_revenue: Number(totalRevenue.toFixed(2)),
    by_month,
    by_product,
    by_customer,
    generated_at: generatedAtIso,
  };
}

// ---------------------------------------------------------------------------
// Cloudflare WorkflowEntrypoint: GenerateSalesReportWorkflow
// ---------------------------------------------------------------------------
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Record<string, any>,
  SalesReportWorkflowParams
> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportWorkflowParams>>,
    step: WorkflowStep
  ): Promise<Record<string, unknown>> {
    const { reportId, year, tenant, approvalTimeout } = event.payload;
    const months = event.payload.months ?? 12;
    const needsLargeConfirm = months > 12;
    const progressOffset = needsLargeConfirm ? 1 : 0;
    const timeout = (approvalTimeout || DEFAULT_APPROVAL_TIMEOUT) as any;
    const startedAtIso =
      event.timestamp instanceof Date
        ? event.timestamp.toISOString()
        : new Date(event.timestamp || Date.now()).toISOString();

    // Step 1: Verify the report starter is still an authorized member of orgId.
    const starterCheck = await step.do(
      "verify-starter-authority",
      { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
      async () => {
        return withSpan(
          "workflow.step.verify_starter_authority",
          { env: this.env, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, attributes: { report_id: reportId } },
          async () => {
            const auth = await verifyStarterAuthority(this.env, tenant.orgId, tenant.userId);
            if (!auth.authorized) {
              await updateReportProgress(this.env, tenant.orgId, reportId, {
                status: "refused",
                current_step: "verify-starter-authority",
                refusal_reason: auth.reason,
              });
              return { authorized: false as const, reason: auth.reason };
            }
            const billingCheck = await verifyBillingForBackgroundWork(this.env, tenant.orgId, {
              kind: "report",
            });
            if (!billingCheck.ok) {
              await updateReportProgress(this.env, tenant.orgId, reportId, {
                status: "refused",
                current_step: "verify-starter-authority",
                refusal_reason: billingCheck.reason,
              });
              return { authorized: false as const, reason: billingCheck.reason };
            }
            if (needsLargeConfirm) {
              const elicitation = buildLargeReportElicitation(year, months);
              await updateReportProgress(this.env, tenant.orgId, reportId, {
                status: "input_required",
                current_step: "wait-for-large-report-confirmation",
                progress_current: 1,
                elicitation_json: elicitation,
              });
            } else {
              await updateReportProgress(this.env, tenant.orgId, reportId, {
                status: "reading_orders",
                current_step: "read-orders-page-0",
                progress_current: 1,
              });
            }
            return { authorized: true as const, role: auth.role };
          }
        );
      }
    );

    if (!starterCheck.authorized) {
      return {
        report_id: reportId,
        orgId: tenant.orgId,
        status: "refused",
        reason: starterCheck.reason,
      };
    }

    // Step 1b (only when months > 12): Pause in input_required until the starting user
    // confirms via tasks/update, then re-verify in D1 that the starter is still a company member.
    if (needsLargeConfirm) {
      let confirmPayload: LargeReportConfirmEventPayload;
      try {
        const confirmEvent = await step.waitForEvent<LargeReportConfirmEventPayload>(
          "wait-for-large-report-confirmation",
          {
            type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
            timeout,
          }
        );
        confirmPayload = confirmEvent.payload;
      } catch (waitErr: unknown) {
        const errMsg = waitErr instanceof Error ? waitErr.message : String(waitErr);
        const reason = `Cancelled: large-report confirmation timed out or was terminated (${errMsg}).`;
        await step.do("mark-confirmation-cancelled", async () => {
          await markReportCancelled(this.env, tenant.orgId, reportId, "system", reason);
          return { cancelled: true };
        });
        return { report_id: reportId, orgId: tenant.orgId, status: "cancelled", reason };
      }

      const confirmCheck = await step.do(
        "verify-confirmation-and-authority",
        { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
        async () => {
          if (
            !confirmPayload ||
            confirmPayload.orgId !== tenant.orgId ||
            confirmPayload.userId !== tenant.userId
          ) {
            const reason =
              "Cancelled: confirmation answer must come from the same company and user who started the task.";
            await markReportCancelled(
              this.env,
              tenant.orgId,
              reportId,
              confirmPayload?.userId || "unknown",
              reason
            );
            return { proceed: false as const, reason };
          }

          // Runtime authority re-check: user must STILL be a company member when answer arrives.
          const memberCheck = await verifyStarterAuthority(this.env, tenant.orgId, tenant.userId);
          if (!memberCheck.authorized) {
            const reason = `Cancelled while waiting for input: ${memberCheck.reason}`;
            await markReportCancelled(this.env, tenant.orgId, reportId, tenant.userId, reason);
            return { proceed: false as const, reason };
          }

          if (confirmPayload.action !== "accept" || !confirmPayload.confirmed) {
            const reason = `Cancelled by user '${tenant.userId}' during large-report confirmation.`;
            await markReportCancelled(this.env, tenant.orgId, reportId, tenant.userId, reason);
            return { proceed: false as const, reason };
          }

          await updateReportProgress(this.env, tenant.orgId, reportId, {
            status: "reading_orders",
            current_step: "read-orders-page-0",
            progress_current: 2,
            elicitation_json: null,
            confirmed_by: confirmPayload.userId,
            confirmed_at: confirmPayload.respondedAt,
          });
          return { proceed: true as const };
        }
      );

      if (!confirmCheck.proceed) {
        return {
          report_id: reportId,
          orgId: tenant.orgId,
          status: "cancelled",
          reason: confirmCheck.reason,
        };
      }
    }

    // Step 2+: Read the requested window of company orders from Neon in deterministic pages.
    const allLines: ReportOrderLine[] = [];
    let pageIndex = 0;
    let hasMore = true;

    while (hasMore && pageIndex < MAX_REPORT_PAGES) {
      const currentPage = pageIndex;
      const pageResult = await step.do(
        `read-orders-page-${currentPage}`,
        { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
        async () => {
          return readOrdersPageForWindow(
            this.env,
            tenant.orgId,
            year,
            months,
            currentPage,
            REPORT_PAGE_SIZE
          );
        }
      );
      allLines.push(...pageResult.rows);
      hasMore = pageResult.hasMore;
      pageIndex++;
      if (hasMore && pageIndex < MAX_REPORT_PAGES) {
        await step.sleep(`pace-after-page-${currentPage}`, "1 second");
      }
    }

    const truncated = hasMore;

    // Step 3: Compute totals by month, product, and customer.
    const summary = await step.do(
      "compute-sales-summaries",
      { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
      async () => {
        return withSpan(
          "workflow.step.compute_sales_summaries",
          { env: this.env, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, attributes: { report_id: reportId, line_count: allLines.length } },
          async () => {
            await updateReportProgress(this.env, tenant.orgId, reportId, {
              status: "computing_summaries",
              current_step: "compute-sales-summaries",
              progress_current: 2 + progressOffset,
            });
            return computeSalesSummaries(year, months, pageIndex, allLines, startedAtIso, truncated);
          }
        );
      }
    );

    // Step 4: Save the draft report to Neon reports table owned by (org_id, user_id).
    await step.do(
      "save-draft-report",
      { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
      async () => {
        await updateReportProgress(this.env, tenant.orgId, reportId, {
          status: "awaiting_approval",
          current_step: "wait-for-manager-approval",
          progress_current: 3 + progressOffset,
          order_count: summary.total_orders,
          total_revenue: summary.total_revenue,
          summary_json: summary,
        });
        return { saved: true, reportId };
      }
    );

    // Step 5: Hibernate with zero CPU while waiting for a company admin's approval event.
    let approvalPayload: ReportApprovalEventPayload;
    try {
      const approvalEvent = await step.waitForEvent<ReportApprovalEventPayload>(
        "wait-for-manager-approval",
        {
          type: REPORT_APPROVAL_EVENT_TYPE,
          timeout,
        }
      );
      approvalPayload = approvalEvent.payload;
    } catch (waitErr: unknown) {
      const errMsg = waitErr instanceof Error ? waitErr.message : String(waitErr);
      const reason = `Approval timed out or failed before a company admin responded (${errMsg}).`;
      await step.do("mark-approval-timed-out", async () => {
        await updateReportProgress(this.env, tenant.orgId, reportId, {
          status: "timed_out",
          current_step: "wait-for-manager-approval",
          error_message: reason,
        });
        return { timedOut: true };
      });
      return {
        report_id: reportId,
        orgId: tenant.orgId,
        status: "timed_out",
        error: reason,
      };
    }

    // Step 6: Re-check runtime authority in D1 right before publishing.
    const publishResult = await step.do(
      "verify-and-publish-report",
      { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
      async () => {
        if (!approvalPayload || approvalPayload.orgId !== tenant.orgId) {
          const reason = "Refused: approval event tenant does not match report company.";
          await updateReportProgress(this.env, tenant.orgId, reportId, {
            status: "refused",
            current_step: "verify-and-publish-report",
            refusal_reason: reason,
          });
          return { status: "refused" as const, reason };
        }

        const approverCheck = await verifyApproverAdminAuthority(
          this.env,
          tenant.orgId,
          approvalPayload.approverUserId
        );
        if (!approverCheck.authorized) {
          await updateReportProgress(this.env, tenant.orgId, reportId, {
            status: "refused",
            current_step: "verify-and-publish-report",
            refusal_reason: approverCheck.reason,
          });
          return { status: "refused" as const, reason: approverCheck.reason };
        }

        const starterRecheck = await verifyStarterAuthority(
          this.env,
          tenant.orgId,
          tenant.userId
        );
        if (!starterRecheck.authorized) {
          await updateReportProgress(this.env, tenant.orgId, reportId, {
            status: "refused",
            current_step: "verify-and-publish-report",
            refusal_reason: starterRecheck.reason,
          });
          return { status: "refused" as const, reason: starterRecheck.reason };
        }

        const billingRecheck = await verifyBillingForBackgroundWork(this.env, tenant.orgId, {
          kind: "report",
        });
        if (!billingRecheck.ok) {
          await updateReportProgress(this.env, tenant.orgId, reportId, {
            status: "refused",
            current_step: "verify-and-publish-report",
            refusal_reason: billingRecheck.reason,
          });
          return { status: "refused" as const, reason: billingRecheck.reason };
        }

        if (approvalPayload.decision === "reject") {
          const reason = `Rejected by admin '${approvalPayload.approverUserId}'${
            approvalPayload.note ? `: ${approvalPayload.note}` : "."
          }`;
          await updateReportProgress(this.env, tenant.orgId, reportId, {
            status: "refused",
            current_step: "verify-and-publish-report",
            refusal_reason: reason,
            approved_by: approvalPayload.approverUserId,
            approved_at: approvalPayload.approvedAt,
          });
          return { status: "refused" as const, reason };
        }

        await updateReportProgress(this.env, tenant.orgId, reportId, {
          status: "published",
          current_step: "published",
          progress_current: 5 + progressOffset,
          approved_by: approvalPayload.approverUserId,
          approved_at: approvalPayload.approvedAt,
          markPublished: true,
        });

        return {
          status: "published" as const,
          report_id: reportId,
          orgId: tenant.orgId,
          approved_by: approvalPayload.approverUserId,
          total_orders: summary.total_orders,
          total_revenue: summary.total_revenue,
        };
      }
    );

    return publishResult;
  }
}

// ---------------------------------------------------------------------------
// In-Memory Workflow Engine for Node Vitest
// ---------------------------------------------------------------------------
interface InMemoryRunRecord {
  id: string;
  status: "queued" | "running" | "waiting" | "complete" | "errored" | "terminated";
  terminated: boolean;
  output?: unknown;
  error?: { name: string; message: string };
  stepCache: Map<string, unknown>;
  stepAttempts: Map<string, number>;
  sleepCalls: Array<{ name: string; duration: string | number }>;
  waitingEventType: string | null;
  resolveEvent: ((event: { payload: unknown; timestamp: Date; type: string }) => void) | null;
  rejectEvent: ((err: Error) => void) | null;
  bufferedEvents: Array<{ type: string; payload: unknown }>;
  waitingSignalResolvers: Array<{ eventType?: string; resolve: () => void }>;
  donePromise: Promise<void>;
}

export class InMemoryWorkflowBinding implements WorkflowBindingLike<SalesReportWorkflowParams> {
  readonly runs = new Map<string, InMemoryRunRecord>();
  readonly failOnceSteps = new Set<string>();
  private readonly failedOnceAlready = new Set<string>();
  onBeforeStep?: (stepName: string, instanceId: string) => void | Promise<void>;
  private envGetter: () => Record<string, any>;

  constructor(envGetter: () => Record<string, any> = () => ({})) {
    this.envGetter = envGetter;
  }

  setEnvGetter(fn: () => Record<string, any>): void {
    this.envGetter = fn;
  }

  clear(): void {
    this.runs.clear();
    this.failOnceSteps.clear();
    this.failedOnceAlready.clear();
    this.onBeforeStep = undefined;
  }

  async create(options?: {
    id?: string;
    params?: SalesReportWorkflowParams;
  }): Promise<WorkflowInstanceHandleLike> {
    const id = options?.id || `wf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (this.runs.has(id)) {
      throw new Error(`Workflow instance '${id}' already exists.`);
    }
    const params = options?.params!;

    const record: InMemoryRunRecord = {
      id,
      status: "running",
      terminated: false,
      stepCache: new Map(),
      stepAttempts: new Map(),
      sleepCalls: [],
      waitingEventType: null,
      resolveEvent: null,
      rejectEvent: null,
      bufferedEvents: [],
      waitingSignalResolvers: [],
      donePromise: Promise.resolve(),
    };
    this.runs.set(id, record);

    const stepMock = {
      do: async <T>(
        name: string,
        configOrFn: any,
        maybeFn?: (ctx: any) => Promise<T>
      ): Promise<T> => {
        if (record.terminated) {
          throw new Error("Workflow instance terminated");
        }
        const fn: (ctx: any) => Promise<T> =
          typeof configOrFn === "function" ? configOrFn : maybeFn!;
        const config = typeof configOrFn === "function" ? {} : configOrFn || {};
        const retryLimit: number = config?.retries?.limit ?? 0;

        if (record.stepCache.has(name)) {
          return structuredClone(record.stepCache.get(name)) as T;
        }

        let attempt = 0;
        while (true) {
          if (record.terminated) {
            throw new Error("Workflow instance terminated");
          }
          attempt++;
          record.stepAttempts.set(name, (record.stepAttempts.get(name) ?? 0) + 1);
          if (this.onBeforeStep) {
            await this.onBeforeStep(name, id);
          }

          const failKey = `${id}:${name}`;
          try {
            if (this.failOnceSteps.has(name) && !this.failedOnceAlready.has(failKey)) {
              this.failedOnceAlready.add(failKey);
              throw new Error(`Simulated transient failure in step '${name}'`);
            }
            const out = await fn({
              step: { name, count: 1 },
              attempt,
              config,
            });
            record.stepCache.set(name, structuredClone(out));
            return out;
          } catch (err) {
            if (record.terminated || attempt > retryLimit) {
              throw err;
            }
          }
        }
      },
      sleep: async (name: string, duration: string | number) => {
        if (record.terminated) throw new Error("Workflow instance terminated");
        record.sleepCalls.push({ name, duration });
      },
      sleepUntil: async () => {
        if (record.terminated) throw new Error("Workflow instance terminated");
      },
      waitForEvent: async <T>(
        _name: string,
        opts: { type: string; timeout?: string | number }
      ): Promise<{ payload: Readonly<T>; timestamp: Date; type: string }> => {
        if (record.terminated) {
          throw new Error("Workflow instance terminated");
        }
        const bufferedIdx = record.bufferedEvents.findIndex((e) => e.type === opts.type);
        if (bufferedIdx >= 0) {
          const [evt] = record.bufferedEvents.splice(bufferedIdx, 1);
          return {
            payload: evt.payload as Readonly<T>,
            timestamp: new Date(),
            type: evt.type,
          };
        }

        record.status = "waiting";
        record.waitingEventType = opts.type;
        const remaining: typeof record.waitingSignalResolvers = [];
        for (const waiter of record.waitingSignalResolvers) {
          if (!waiter.eventType || waiter.eventType === opts.type) {
            waiter.resolve();
          } else {
            remaining.push(waiter);
          }
        }
        record.waitingSignalResolvers = remaining;

        return new Promise((resolve, reject) => {
          record.resolveEvent = (e) => {
            record.status = "running";
            record.waitingEventType = null;
            record.resolveEvent = null;
            record.rejectEvent = null;
            resolve(e as { payload: Readonly<T>; timestamp: Date; type: string });
          };
          record.rejectEvent = (err) => {
            record.waitingEventType = null;
            record.resolveEvent = null;
            record.rejectEvent = null;
            if (!record.terminated) record.status = "running";
            reject(err);
          };
        });
      },
    } as unknown as WorkflowStep;

    const wf = new GenerateSalesReportWorkflow({} as any, this.envGetter());
    record.donePromise = wf
      .run(
        {
          payload: params,
          timestamp: new Date(),
          instanceId: id,
          workflowName: SALES_REPORT_WORKFLOW_NAME,
        },
        stepMock
      )
      .then((out) => {
        if (!record.terminated) {
          record.status = "complete";
          record.output = out;
        }
      })
      .catch((err) => {
        if (!record.terminated) {
          record.status = "errored";
          record.error = {
            name: err instanceof Error ? err.name : "Error",
            message: err instanceof Error ? err.message : String(err),
          };
        }
      });

    return this.makeHandle(record);
  }

  async get(id: string): Promise<WorkflowInstanceHandleLike> {
    const record = this.runs.get(id);
    if (!record) {
      throw new Error(`Workflow instance '${id}' not found.`);
    }
    return this.makeHandle(record);
  }

  async waitUntilWaiting(id: string, eventType?: string): Promise<void> {
    const record = this.runs.get(id);
    if (!record) throw new Error(`Run '${id}' not found`);
    if (
      (record.status === "waiting" && (!eventType || record.waitingEventType === eventType)) ||
      record.status === "complete" ||
      record.status === "errored" ||
      record.status === "terminated"
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      record.waitingSignalResolvers.push({ eventType, resolve });
    });
  }

  async waitUntilDone(id: string): Promise<void> {
    const record = this.runs.get(id);
    if (!record) throw new Error(`Run '${id}' not found`);
    await record.donePromise;
  }

  triggerTimeout(id: string): void {
    const record = this.runs.get(id);
    if (record?.rejectEvent) {
      record.rejectEvent(new Error("Workflow waitForEvent timed out"));
    }
  }

  private makeHandle(record: InMemoryRunRecord): WorkflowInstanceHandleLike {
    return {
      id: record.id,
      status: async () => ({
        status: record.status,
        error: record.error,
        output: record.output,
      }),
      sendEvent: async ({ type, payload }) => {
        if (record.terminated) {
          throw new Error(`Cannot send event to terminated Workflow '${record.id}'.`);
        }
        if (record.waitingEventType === type && record.resolveEvent) {
          record.resolveEvent({ type, payload, timestamp: new Date() });
        } else {
          record.bufferedEvents.push({ type, payload });
        }
      },
      terminate: async () => {
        record.terminated = true;
        record.status = "terminated";
        if (record.rejectEvent) {
          record.rejectEvent(new Error("Workflow instance terminated"));
        }
        for (const waiter of record.waitingSignalResolvers.splice(0)) {
          waiter.resolve();
        }
      },
    };
  }
}

export const testSalesReportWorkflow = new InMemoryWorkflowBinding();
