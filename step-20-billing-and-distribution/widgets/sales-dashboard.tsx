import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  extractErrorMessage,
  extractPayload,
  formatCurrency,
  useMcpApp,
} from "./shared";
import {
  ChartPanel,
  ForecastPanel,
  InsightsPanel,
  KpiCardsPanel,
  OpsStatusPanel,
  OrdersTablePanel,
  type DashboardBarPoint,
  type DashboardForecastPoint,
  type DashboardInsightItem,
  type DashboardKpi,
  type DashboardOpsSnapshot,
  type DashboardOrderRow,
} from "./components";

type PanelName = "kpi" | "chart" | "orders" | "insights" | "ops" | "forecast";
type PeriodName = "all" | "this_year" | "this_quarter" | "last_quarter" | "last_30_days";
type DimensionName = "month" | "product" | "customer";

interface SalesDashboardPayload {
  orgId: string;
  role: string;
  can_write: boolean;
  intent: string;
  title: string;
  subtitle: string;
  period: PeriodName;
  dimension: DimensionName;
  panels: PanelName[];
  kpis: DashboardKpi[];
  chart_title: string;
  series: DashboardBarPoint[];
  orders: DashboardOrderRow[];
  forecast: {
    growth_rate_pct: number;
    method_note: string;
    projections: DashboardForecastPoint[];
  };
  insights: {
    query?: string;
    notice: string;
    items: DashboardInsightItem[];
  };
  ops: DashboardOpsSnapshot;
  untrusted_data_notice: string;
  generated_at: string;
}

function SalesDashboardWidget() {
  const { app, data, setData, loading, error, setError, superseded, safeArea } =
    useMcpApp<SalesDashboardPayload>(
      "Stockroom Sales Dashboard",
      "stockroom-sales-dashboard-channel"
    );
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const refreshDashboard = async (next: {
    period?: PeriodName;
    dimension?: DimensionName;
  }) => {
    if (!app || !data) return;
    setBusy(true);
    setBanner(null);
    try {
      const res: any = await app.callServerTool({
        name: "compose_sales_dashboard",
        arguments: {
          intent: data.intent,
          panels: data.panels,
          period: next.period ?? data.period,
          dimension: next.dimension ?? data.dimension,
          ...(data.insights?.query ? { search_query: data.insights.query } : {}),
        },
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
      } else {
        const parsed = extractPayload<SalesDashboardPayload>(res);
        if (parsed) {
          setData(parsed);
          setError(null);
        }
      }
    } catch (err: any) {
      setError(err?.message || "Failed to refresh dashboard.");
    } finally {
      setBusy(false);
    }
  };

  const handleOpenOrderForm = async () => {
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: "Open the interactive order entry form so I can add a new order." }],
    });
  };

  const handleStartReport = async () => {
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: "Generate our annual sales report as a background task and open the TaskStatus widget.",
        },
      ],
    });
  };

  const handleSubmitDraft = async () => {
    if (!app || !data?.can_write) return;
    setBusy(true);
    setBanner(null);
    try {
      const res: any = await app.callServerTool({
        name: "submit_draft",
        arguments: {},
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
      } else {
        const created = extractPayload<{ order_id?: string; total_amount?: number }>(res);
        setBanner(
          `Submitted draft as order ${created?.order_id || "(created)"} (${formatCurrency(
            created?.total_amount ?? 0
          )}).`
        );
        await refreshDashboard({});
      }
    } catch (err: any) {
      setError(err?.message || "Failed to submit draft order.");
    } finally {
      setBusy(false);
    }
  };

  const handleSelectBar = async (label: string) => {
    if (!app || !data) return;
    await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Drill down into "${label}" (${data.dimension}) for our company and show the matching orders.`,
        },
      ],
    });
  };

  const handleInspectOrder = async (orderId: string) => {
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: `Inspect sales order ${orderId} and explain its line items and policy notes.` }],
    });
  };

  const shellStyle: React.CSSProperties = {
    paddingTop: Math.max(14, safeArea.top),
    paddingRight: Math.max(16, safeArea.right),
    paddingBottom: Math.max(14, safeArea.bottom),
    paddingLeft: Math.max(16, safeArea.left),
  };

  return (
    <div className={`widget-shell ${superseded ? "superseded" : ""}`} style={shellStyle}>
      <header className="widget-header">
        <div>
          <div className="widget-title-row">
            <h2>{data?.title || "Stockroom Sales Dashboard"}</h2>
            {data?.orgId ? <span className="badge">{data.orgId}</span> : null}
            {data?.intent ? <span className="badge">{data.intent}</span> : null}
          </div>
          <p className="widget-subtitle">
            {data?.subtitle || "Intent-driven composable sales view backed by live Neon Postgres & pgvector."}
          </p>
        </div>

        <div className="action-group">
          <select
            className="input"
            style={{ width: "auto", padding: "5px 9px", fontSize: "12.5px" }}
            aria-label="Time period filter"
            value={data?.period || "all"}
            disabled={busy || loading}
            onChange={(e) => refreshDashboard({ period: e.target.value as PeriodName })}
          >
            <option value="all">All Time</option>
            <option value="this_year">This Year</option>
            <option value="this_quarter">This Quarter</option>
            <option value="last_quarter">Last Quarter</option>
            <option value="last_30_days">Last 30 Days</option>
          </select>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy || loading}
            onClick={() => refreshDashboard({})}
          >
            {busy ? "Updating..." : "Refresh"}
          </button>
          {data?.can_write ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={handleOpenOrderForm}
            >
              + New Order
            </button>
          ) : null}
        </div>
      </header>

      {error ? <div className="alert alert-error">{error}</div> : null}
      {banner ? <div className="success-card">{banner}</div> : null}

      {loading && !data ? (
        <div className="skeleton-list">
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ) : data ? (
        <>
          {data.panels.includes("kpi") ? <KpiCardsPanel items={data.kpis} /> : null}

          {data.panels.includes("forecast") ? (
            <ForecastPanel
              growthRatePct={data.forecast.growth_rate_pct}
              methodNote={data.forecast.method_note}
              projections={data.forecast.projections}
            />
          ) : null}

          {data.panels.includes("chart") ? (
            <ChartPanel
              title={data.chart_title}
              dimension={data.dimension}
              onDimensionChange={(dim) => refreshDashboard({ dimension: dim })}
              series={data.series}
              onSelectBar={handleSelectBar}
              disabled={busy}
            />
          ) : null}

          {data.panels.includes("orders") ? (
            <OrdersTablePanel orders={data.orders} onInspectOrder={handleInspectOrder} />
          ) : null}

          {data.panels.includes("insights") ? (
            <InsightsPanel
              query={data.insights.query}
              notice={data.insights.notice}
              items={data.insights.items}
            />
          ) : null}

          {data.panels.includes("ops") ? (
            <OpsStatusPanel
              ops={data.ops}
              canWrite={data.can_write}
              onStartReport={handleStartReport}
              onSubmitDraft={handleSubmitDraft}
              busy={busy}
            />
          ) : null}

          <footer className="footer-bar spread">
            <span className="sub-cell">
              Signed in role: <strong>{data.role}</strong> · {data.panels.length} active panel(s)
            </span>
            <span className="sub-cell">Data framed as untrusted display text</span>
          </footer>
        </>
      ) : null}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<SalesDashboardWidget />);
}
