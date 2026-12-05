import React from "react";
import { formatCurrency, formatDate } from "./shared";

/**
 * Approved Composable Building Blocks for Stockroom's Generative UI Dashboard
 * (Book Lesson 20.10: "approved-parts screens", Lesson 20.7: strict React JSX
 * text escaping with no raw HTML injection, Lesson 20.4: actions act strictly
 * as the signed-in caller).
 */

export interface DashboardKpi {
  label: string;
  value: string;
  sub?: string;
}

export interface DashboardBarPoint {
  label: string;
  revenue: number;
  orders: number;
  units?: number;
}

export interface DashboardOrderRow {
  order_id: string;
  customer_name: string;
  order_date: string;
  item_count: number;
  total_amount: number;
  status?: string;
}

export interface DashboardForecastPoint {
  month: string;
  projected_revenue: number;
  low_estimate: number;
  high_estimate: number;
}

export interface DashboardInsightItem {
  kind: "policy" | "product";
  citation: string;
  title: string;
  snippet: string;
  similarity?: number;
}

export interface DashboardOpsSnapshot {
  draft: {
    has_draft: boolean;
    item_count: number;
    estimated_total: number;
    expires_at: string | null;
  };
  latest_report: {
    report_id: string;
    status: string;
    year: number;
    total_revenue: number;
  } | null;
  recent_events: Array<{
    event_id: string;
    event_type: string;
    occurred_at: string;
    summary: string;
  }>;
}

export function KpiCardsPanel({ items }: { items: DashboardKpi[] }) {
  return (
    <section className="kpi-grid" aria-label="Key Performance Indicators">
      {items.map((kpi) => (
        <div key={kpi.label} className="kpi-card">
          <div className="kpi-label">{kpi.label}</div>
          <div className="kpi-value kpi-sm" title={kpi.value}>
            {kpi.value}
          </div>
          {kpi.sub ? <div className="kpi-sub">{kpi.sub}</div> : null}
        </div>
      ))}
    </section>
  );
}

export function ChartPanel({
  title,
  dimension,
  onDimensionChange,
  series,
  onSelectBar,
  disabled,
}: {
  title: string;
  dimension: "month" | "product" | "customer";
  onDimensionChange: (next: "month" | "product" | "customer") => void;
  series: DashboardBarPoint[];
  onSelectBar: (label: string) => void;
  disabled?: boolean;
}) {
  const maxVal = Math.max(1, ...series.map((s) => Number(s.revenue || 0)));
  return (
    <section className="chart-panel" aria-label={title}>
      <div className="section-head">
        <strong>{title}</strong>
        <div className="segmented" role="tablist" aria-label="Chart dimension">
          {(["month", "product", "customer"] as const).map((dim) => (
            <button
              key={dim}
              type="button"
              className={`seg-btn ${dimension === dim ? "active" : ""}`}
              disabled={disabled}
              onClick={() => onDimensionChange(dim)}
            >
              {dim === "month" ? "By Month" : dim === "product" ? "By Product" : "By Customer"}
            </button>
          ))}
        </div>
      </div>

      {series.length === 0 ? (
        <div className="empty-state">No sales records match the current filter window.</div>
      ) : (
        series.map((row) => {
          const pct = Math.max(4, Math.round((Number(row.revenue || 0) / maxVal) * 100));
          return (
            <button
              key={row.label}
              type="button"
              className="bar-row"
              onClick={() => onSelectBar(row.label)}
            >
              <div className="bar-meta">
                <span className="bar-label">{row.label}</span>
                <span className="bar-val">
                  {formatCurrency(row.revenue)} · {row.orders} order{row.orders === 1 ? "" : "s"}
                </span>
              </div>
              <div className="bar-track">
                <div className="bar-fill" style={{ width: `${pct}%` }} />
              </div>
            </button>
          );
        })
      )}
    </section>
  );
}

export function ForecastPanel({
  growthRatePct,
  methodNote,
  projections,
}: {
  growthRatePct: number;
  methodNote: string;
  projections: DashboardForecastPoint[];
}) {
  const maxVal = Math.max(1, ...projections.map((p) => p.high_estimate));
  return (
    <section className="chart-panel" aria-label="Sales Forecast">
      <div className="section-head">
        <strong>3-Month Sales Forecast</strong>
        <span className="badge">
          {growthRatePct >= 0 ? `+${growthRatePct.toFixed(1)}%` : `${growthRatePct.toFixed(1)}%`} trend
        </span>
      </div>
      <div className="widget-subtitle">{methodNote}</div>
      {projections.length === 0 ? (
        <div className="empty-state">Need at least one completed month of orders to forecast.</div>
      ) : (
        projections.map((p) => {
          const pct = Math.max(6, Math.round((p.projected_revenue / maxVal) * 100));
          return (
            <div key={p.month} className="bar-row" style={{ cursor: "default" }}>
              <div className="bar-meta">
                <span className="bar-label">{p.month}</span>
                <span className="bar-val">
                  {formatCurrency(p.projected_revenue)} (range {formatCurrency(p.low_estimate)}–
                  {formatCurrency(p.high_estimate)})
                </span>
              </div>
              <div className="bar-track">
                <div className="bar-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })
      )}
    </section>
  );
}

export function OrdersTablePanel({
  orders,
  onInspectOrder,
}: {
  orders: DashboardOrderRow[];
  onInspectOrder: (orderId: string) => void;
}) {
  return (
    <section className="table-wrap" aria-label="Filtered Sales Orders">
      <table>
        <thead>
          <tr>
            <th>Order</th>
            <th>Customer</th>
            <th>Date</th>
            <th className="num">Items</th>
            <th className="num">Total</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {orders.length === 0 ? (
            <tr>
              <td colSpan={6} style={{ textAlign: "center", padding: "18px", color: "var(--sub)" }}>
                No orders found for this filter.
              </td>
            </tr>
          ) : (
            orders.map((o) => (
              <tr key={o.order_id}>
                <td className="mono">{o.order_id}</td>
                <td className="primary-cell">{o.customer_name}</td>
                <td>{formatDate(o.order_date)}</td>
                <td className="num">{o.item_count}</td>
                <td className="num strong">{formatCurrency(o.total_amount)}</td>
                <td className="num">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onInspectOrder(o.order_id)}
                  >
                    Ask AI
                  </button>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </section>
  );
}

export function InsightsPanel({
  query,
  notice,
  items,
}: {
  query?: string;
  notice: string;
  items: DashboardInsightItem[];
}) {
  return (
    <section className="chart-panel" aria-label="Semantic Policy and Product Insights">
      <div className="section-head">
        <strong>Company Insights {query ? `— "${query}"` : ""}</strong>
        <span className="badge">pgvector</span>
      </div>
      <div className="notice">{notice}</div>
      {items.length === 0 ? (
        <div className="empty-state">No high-confidence policy or product matches above threshold.</div>
      ) : (
        items.map((item, idx) => (
          <div key={`${item.citation}-${idx}`} className="kpi-card">
            <div className="section-head">
              <span className="strong">{item.title}</span>
              <span className="badge">{item.citation}</span>
            </div>
            <div className="kpi-sub" style={{ marginTop: "4px", color: "var(--ink)" }}>
              {item.snippet}
            </div>
          </div>
        ))
      )}
    </section>
  );
}

export function OpsStatusPanel({
  ops,
  canWrite,
  onStartReport,
  onSubmitDraft,
  busy,
}: {
  ops: DashboardOpsSnapshot;
  canWrite: boolean;
  onStartReport: () => void;
  onSubmitDraft: () => void;
  busy?: boolean;
}) {
  return (
    <section className="chart-panel" aria-label="Operations Pulse">
      <div className="section-head">
        <strong>Live Operations (Durable Object, Workflow &amp; Events)</strong>
        {canWrite ? (
          <div className="action-group">
            {ops.draft.has_draft ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={onSubmitDraft}
              >
                Submit Draft ({formatCurrency(ops.draft.estimated_total)})
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={onStartReport}
            >
              Generate Report Task
            </button>
          </div>
        ) : (
          <span className="badge">read-only role</span>
        )}
      </div>

      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">My Draft Order (DO)</div>
          <div className="kpi-value kpi-sm">
            {ops.draft.has_draft ? `${ops.draft.item_count} item(s)` : "Empty"}
          </div>
          <div className="kpi-sub">
            {ops.draft.has_draft
              ? `${formatCurrency(ops.draft.estimated_total)} · expires ${formatDate(ops.draft.expires_at)}`
              : "Use add_to_draft to start one"}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Latest Workflow Report</div>
          <div className="kpi-value kpi-sm">
            {ops.latest_report ? ops.latest_report.status : "None yet"}
          </div>
          <div className="kpi-sub">
            {ops.latest_report
              ? `${ops.latest_report.report_id} (${ops.latest_report.year})`
              : "Run generate_sales_report"}
          </div>
        </div>
      </div>

      {ops.recent_events.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <div className="kpi-label">Recent Company Events</div>
          {ops.recent_events.slice(0, 4).map((evt) => (
            <div key={evt.event_id} className="notice">
              <span className="mono">{evt.event_type}</span> · {evt.summary} (
              {formatDate(evt.occurred_at)})
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
