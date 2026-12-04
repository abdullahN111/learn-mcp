import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  extractErrorMessage,
  extractPayload,
  formatCurrency,
  useMcpApp,
} from "./shared.js";

type GroupBy = "month" | "product" | "customer";

interface SummaryRow {
  label: string;
  total_sales: number;
  secondary_value?: number;
  secondary_label?: string;
}

interface SalesSummaryPayload {
  orgId: string;
  group_by: GroupBy;
  total_revenue: number;
  total_orders?: number;
  summary: SummaryRow[];
}

const DIMENSIONS: Array<{ key: GroupBy; label: string }> = [
  { key: "month", label: "By Month" },
  { key: "product", label: "By Product" },
  { key: "customer", label: "By Customer" },
];

function SalesChartApp() {
  const { app, data, setData, loading, error, setError, superseded, safeArea } =
    useMcpApp<SalesSummaryPayload>("StockroomSalesChart", "stockroom-sales-chart");

  const [switching, setSwitching] = useState<GroupBy | null>(null);
  const [selectedLabel, setSelectedLabel] = useState<string | null>(null);

  const rows = data?.summary ?? [];
  const activeGroup: GroupBy = data?.group_by ?? "month";

  const maxSales = useMemo(() => {
    const max = Math.max(...rows.map((r) => Number(r.total_sales || 0)), 0);
    return max > 0 ? max : 1;
  }, [rows]);

  const topItem = useMemo(() => {
    if (rows.length === 0) return null;
    return rows.reduce((best, r) => (Number(r.total_sales) > Number(best.total_sales) ? r : best), rows[0]);
  }, [rows]);

  const selectedRow = useMemo(
    () => rows.find((r) => r.label === selectedLabel) || null,
    [rows, selectedLabel]
  );

  const handleSwitchDimension = async (groupBy: GroupBy) => {
    if (!app || superseded || groupBy === activeGroup) return;
    setSwitching(groupBy);
    setError(null);
    setSelectedLabel(null);
    try {
      const res: any = await app.callServerTool({
        name: "get_sales_summary",
        arguments: { group_by: groupBy },
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
      } else {
        const next = extractPayload<SalesSummaryPayload>(res);
        if (next) {
          setData(next);
          app.updateModelContext?.({
            content: [
              {
                type: "text",
                text: `User switched SalesChart to group_by="${groupBy}" for ${next.orgId}.`,
              },
            ],
          });
        }
      }
    } catch (err: any) {
      setError(err?.message || "Failed to update sales chart.");
    } finally {
      setSwitching(null);
    }
  };

  const handleAnalyzeSelected = () => {
    if (!app || superseded || !selectedRow) return;
    app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Analyze sales performance for "${selectedRow.label}" (${formatCurrency(selectedRow.total_sales)}) in our ${activeGroup} sales breakdown.`,
        },
      ],
    });
  };

  return (
    <div
      className={`widget-shell ${superseded ? "superseded" : ""}`}
      style={{
        paddingTop: safeArea.top || undefined,
        paddingRight: safeArea.right || undefined,
        paddingBottom: safeArea.bottom || undefined,
        paddingLeft: safeArea.left || undefined,
      }}
    >
      <div className="widget-header">
        <div>
          <div className="widget-title-row">
            <h2>Sales Performance</h2>
            {data?.orgId && <span className="badge">{data.orgId}</span>}
          </div>
          <p className="widget-subtitle">Revenue breakdown by {activeGroup}</p>
        </div>
        <div className="segmented" role="tablist" aria-label="Sales grouping dimension">
          {DIMENSIONS.map((dim) => (
            <button
              key={dim.key}
              type="button"
              role="tab"
              aria-selected={activeGroup === dim.key}
              className={`seg-btn ${activeGroup === dim.key ? "active" : ""}`}
              onClick={() => handleSwitchDimension(dim.key)}
              disabled={switching !== null || superseded}
            >
              {switching === dim.key ? "…" : dim.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <div className="skeleton-list" aria-busy="true">
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ) : (
        <>
          <div className="kpi-grid">
            <div className="kpi-card">
              <div className="kpi-label">Total Revenue</div>
              <div className="kpi-value">{formatCurrency(data?.total_revenue ?? 0)}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Top {activeGroup}</div>
              <div className="kpi-value kpi-sm">{topItem ? topItem.label : "—"}</div>
              {topItem && <div className="kpi-sub">{formatCurrency(topItem.total_sales)}</div>}
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Segments</div>
              <div className="kpi-value">{rows.length}</div>
              {typeof data?.total_orders === "number" && (
                <div className="kpi-sub">{data.total_orders} orders total</div>
              )}
            </div>
          </div>

          {rows.length === 0 ? (
            <div className="empty-state">
              <p>No sales data recorded yet for this company.</p>
            </div>
          ) : (
            <div className="chart-panel" role="img" aria-label={`Bar chart of sales by ${activeGroup}`}>
              {rows.map((row) => {
                const value = Number(row.total_sales || 0);
                const pct = Math.max(4, Math.round((value / maxSales) * 100));
                const isSelected = selectedLabel === row.label;
                return (
                  <button
                    key={row.label}
                    type="button"
                    className={`bar-row ${isSelected ? "selected" : ""}`}
                    onClick={() => setSelectedLabel(isSelected ? null : row.label)}
                    disabled={superseded}
                  >
                    <div className="bar-meta">
                      <span className="bar-label">{row.label}</span>
                      <span className="bar-val">
                        {formatCurrency(value)}
                        {row.secondary_label && row.secondary_value !== undefined
                          ? ` · ${row.secondary_value} ${row.secondary_label}`
                          : ""}
                      </span>
                    </div>
                    <div className="bar-track">
                      <div className="bar-fill" style={{ width: `${pct}%` }} />
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {selectedRow && (
            <div className="footer-bar spread">
              <span className="widget-subtitle">
                Selected: <strong>{selectedRow.label}</strong> ({formatCurrency(selectedRow.total_sales)})
              </span>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleAnalyzeSelected}
                disabled={superseded}
              >
                Ask Assistant to Analyze
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<SalesChartApp />);
}
