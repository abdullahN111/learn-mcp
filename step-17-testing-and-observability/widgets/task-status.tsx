import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  extractErrorMessage,
  extractPayload,
  formatCurrency,
  formatDate,
  useMcpApp,
} from "./shared.js";

interface MonthlySummary {
  month: string;
  order_count: number;
  units: number;
  revenue: number;
}

interface ProductSummary {
  product_id: string;
  product_name: string;
  units: number;
  revenue: number;
}

interface CustomerSummary {
  customer_id: string;
  customer_name: string;
  order_count: number;
  revenue: number;
}

interface ReportSummary {
  year: number;
  months?: number;
  pages_read: number;
  total_orders: number;
  total_units: number;
  total_revenue: number;
  by_month: MonthlySummary[];
  by_product: ProductSummary[];
  by_customer: CustomerSummary[];
}

interface TaskStatusPayload {
  task?: {
    taskId?: string;
    status?: string;
    statusMessage?: string;
    progress?: { current: number; total: number; step?: string };
    inputRequired?: {
      message?: string;
      scope?: { year: number; months: number; start_date: string; end_date: string };
    };
  };
  report_id?: string;
  taskId?: string;
  orgId?: string;
  year?: number;
  months?: number;
  status?: string;
  task_status?: string;
  workflow_status?: string | null;
  current_step?: string;
  progress?: { current: number; total: number; step?: string };
  finished?: boolean;
  order_count?: number;
  total_revenue?: number;
  summary?: ReportSummary | null;
  elicitation?: {
    message?: string;
    scope?: { year: number; months: number; start_date: string; end_date: string };
  } | null;
  approved_by?: string | null;
  published_at?: string | null;
  refusal_reason?: string | null;
  error_message?: string | null;
  next_action?: string;
}

function TaskStatusApp() {
  const { app, data, setData, loading, error, setError, superseded, safeArea } =
    useMcpApp<TaskStatusPayload>("stockroom-task-status", "stockroom-task-status");
  const [busy, setBusy] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [approvalNote, setApprovalNote] = useState("");

  const reportId = data?.report_id || data?.taskId || data?.task?.taskId || "";
  const status = data?.status || data?.task_status || data?.task?.status || "queued";
  const effectiveStep = data?.current_step || data?.progress?.step || data?.task?.progress?.step || "queued";
  const effectiveProgress = data?.progress || data?.task?.progress;
  const effectiveElicitation = data?.elicitation || data?.task?.inputRequired || null;
  const isFinished = Boolean(
    data?.finished ||
      status === "published" ||
      status === "completed" ||
      status === "cancelled" ||
      status === "refused" ||
      status === "timed_out" ||
      status === "failed"
  );

  async function refreshStatus() {
    if (!app || !reportId) return;
    try {
      const res = await app.callServerTool({
        name: "get_report_status",
        arguments: { report_id: reportId },
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
        return;
      }
      const next = extractPayload<TaskStatusPayload>(res);
      if (next) {
        setData(next);
        setError(null);
      }
    } catch (err: any) {
      setError(err?.message || "Failed to refresh task status.");
    }
  }

  useEffect(() => {
    if (!app || !reportId || isFinished || status === "input_required" || status === "awaiting_approval") {
      return;
    }
    const timer = setInterval(() => {
      void refreshStatus();
    }, 2500);
    return () => clearInterval(timer);
  }, [app, reportId, isFinished, status]);

  async function handleConfirm(confirm: boolean) {
    if (!app || !reportId) return;
    setBusy(true);
    setActionMsg(null);
    try {
      const res = await app.callServerTool({
        name: "confirm_sales_report",
        arguments: { report_id: reportId, confirm },
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
      } else {
        setActionMsg(confirm ? "Confirmed large report. Resuming Workflow..." : "Cancelled large report.");
        setTimeout(() => void refreshStatus(), 1200);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleApproval(decision: "approve" | "reject") {
    if (!app || !reportId) return;
    setBusy(true);
    setActionMsg(null);
    try {
      const res = await app.callServerTool({
        name: "approve_report",
        arguments: {
          report_id: reportId,
          decision,
          ...(approvalNote.trim() ? { note: approvalNote.trim() } : {}),
        },
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
      } else {
        setActionMsg(
          decision === "approve"
            ? "Approval sent! Verifying authority and publishing..."
            : "Rejection sent! Updating report status..."
        );
        setTimeout(() => void refreshStatus(), 1500);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel() {
    if (!app || !reportId) return;
    setBusy(true);
    setActionMsg(null);
    try {
      const res = await app.callServerTool({
        name: "cancel_sales_report",
        arguments: { report_id: reportId },
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
      } else {
        setActionMsg("Task cancelled and Workflow terminated.");
        await refreshStatus();
      }
    } finally {
      setBusy(false);
    }
  }

  const progCur = effectiveProgress?.current ?? 0;
  const progTot = Math.max(1, effectiveProgress?.total ?? 5);
  const pct = Math.min(100, Math.round((progCur / progTot) * 100));

  return (
    <div
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={{
        paddingTop: Math.max(14, safeArea.top),
        paddingBottom: Math.max(14, safeArea.bottom),
      }}
    >
      <div className="widget-header">
        <div>
          <div className="widget-title-row">
            <h2>Sales Report Task</h2>
            <span className="badge">{status}</span>
          </div>
          <p className="widget-subtitle">
            {reportId ? (
              <>
                <span className="mono">{reportId}</span>
                {data?.year ? ` · FY ${data.year} (${data.months ?? 12} mo)` : ""}
              </>
            ) : (
              "Durable Cloudflare Workflow + MCP Tasks"
            )}
          </p>
        </div>
        <div className="action-group">
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => void refreshStatus()}
            disabled={busy || !reportId}
          >
            Refresh
          </button>
          {!isFinished && reportId ? (
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => void handleCancel()}
              disabled={busy}
            >
              Cancel Task
            </button>
          ) : null}
        </div>
      </div>

      {error ? <div className="alert alert-error">{error}</div> : null}
      {actionMsg ? <div className="notice">{actionMsg}</div> : null}

      {loading && !data ? (
        <div className="skeleton-list">
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ) : null}

      {data ? (
        <>
          <div className="chart-panel">
            <div className="bar-meta">
              <span className="bar-label">Step: {effectiveStep}</span>
              <span className="bar-val">
                {progCur}/{progTot} ({pct}%)
              </span>
            </div>
            <div className="bar-track">
              <div className="bar-fill" style={{ width: `${pct}%` }} />
            </div>
            {data.next_action ? <div className="sub-cell">{data.next_action}</div> : null}
          </div>

          {status === "input_required" ? (
            <div className="chart-panel">
              <div className="strong">Confirmation Required (Large Report)</div>
              <div className="sub-cell">
                {effectiveElicitation?.message ||
                  `This report spans ${data.months ?? 18} months and requires your confirmation before scanning Neon.`}
              </div>
              <div className="action-group">
                <button
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => void handleConfirm(true)}
                >
                  Confirm &amp; Continue
                </button>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={busy}
                  onClick={() => void handleConfirm(false)}
                >
                  Decline &amp; Cancel
                </button>
              </div>
            </div>
          ) : null}

          {status === "awaiting_approval" ? (
            <div className="chart-panel">
              <div className="strong">Manager Approval Required</div>
              <div className="sub-cell">
                Draft totals are saved in Neon. A company admin must approve to publish this report.
              </div>
              <input
                className="input"
                type="text"
                placeholder="Optional approval or rejection note..."
                value={approvalNote}
                onChange={(e) => setApprovalNote(e.target.value)}
                disabled={busy}
              />
              <div className="action-group">
                <button
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => void handleApproval("approve")}
                >
                  Approve &amp; Publish
                </button>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={busy}
                  onClick={() => void handleApproval("reject")}
                >
                  Reject Report
                </button>
              </div>
            </div>
          ) : null}

          {status === "published" ? (
            <div className="success-card">
              <div className="success-title">Report Published</div>
              <div>
                Approved by <span className="mono">{data.approved_by || "admin"}</span> on{" "}
                {formatDate(data.published_at)}
              </div>
            </div>
          ) : null}

          {data.refusal_reason ? <div className="alert alert-error">{data.refusal_reason}</div> : null}
          {data.error_message ? <div className="alert alert-error">{data.error_message}</div> : null}

          {data.summary ? (
            <>
              <div className="kpi-grid">
                <div className="kpi-card">
                  <div className="kpi-label">Orders</div>
                  <div className="kpi-value">{data.summary.total_orders}</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Revenue</div>
                  <div className="kpi-value">{formatCurrency(data.summary.total_revenue)}</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Units</div>
                  <div className="kpi-value">{data.summary.total_units}</div>
                </div>
                <div className="kpi-card">
                  <div className="kpi-label">Pages Read</div>
                  <div className="kpi-value">{data.summary.pages_read}</div>
                </div>
              </div>

              {data.summary.by_month.length > 0 ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Month</th>
                        <th className="num">Orders</th>
                        <th className="num">Units</th>
                        <th className="num">Revenue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.summary.by_month.map((m) => (
                        <tr key={m.month}>
                          <td className="mono">{m.month}</td>
                          <td className="num">{m.order_count}</td>
                          <td className="num">{m.units}</td>
                          <td className="num strong">{formatCurrency(m.revenue)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<TaskStatusApp />);
}
