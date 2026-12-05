import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useMcpWidget, badgeStyle, cardStyle, buttonStyle } from "./shared.js";

interface InventoryDashboardPayload {
  orgId: string;
  role: string;
  can_write: boolean;
  intent: string;
  panels: string[];
  kpis: {
    total_skus: number;
    low_stock_skus: number;
    total_inventory_value: number;
    open_po_count: number;
    open_po_value: number;
    active_suppliers: number;
  };
  low_stock_items: Array<{ sku: string; name: string; on_hand: number; reorder_point: number; reorder_qty: number; supplier_name: string }>;
  po_pipeline: Array<{ po_id: string; supplier_name: string; status: string; total_cost: number }>;
  supplier_breakdown: Array<{ supplier_name: string; sku_count: number; inventory_value: number; lead_time_days: number }>;
  insights: Array<{ citation: string; excerpt: string; score: number }>;
  recent_events: Array<{ event_type: string; created_at: string; delivery_status: string }>;
  draft_item_count: number;
}

const INTENTS = [
  { id: "stock_overview", label: "Overview" },
  { id: "low_stock_alert", label: "Low Stock" },
  { id: "po_pipeline", label: "PO Pipeline" },
  { id: "supplier_review", label: "Suppliers" },
  { id: "policy_and_stock_audit", label: "Policy Audit" },
];

function InventoryDashboardApp() {
  const { data, theme, app, setData } = useMcpWidget<InventoryDashboardPayload>("Stockroom Inventory Dashboard");
  const [loadingIntent, setLoadingIntent] = useState<string | null>(null);

  async function switchIntent(intent: string) {
    if (!app) return;
    setLoadingIntent(intent);
    try {
      const res = await app.callServerTool({
        name: "compose_inventory_dashboard",
        arguments: { intent },
      });
      const txt = (res?.content?.[0] as any)?.text;
      if (txt) setData(JSON.parse(txt));
    } finally {
      setLoadingIntent(null);
    }
  }

  if (!data) {
    return <div style={{ padding: 16, fontFamily: "system-ui, sans-serif" }}>Loading Stockroom Inventory Dashboard...</div>;
  }

  const dark = theme === "dark";
  const fg = dark ? "#f3f4f6" : "#111827";
  const muted = dark ? "#9ca3af" : "#6b7280";
  const border = dark ? "#374151" : "#e5e7eb";
  const has = (panel: string) => data.panels.includes(panel);

  return (
    <div style={{ fontFamily: "system-ui, -apple-system, sans-serif", color: fg, padding: 14, display: "grid", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17 }}>Stockroom Inventory — {data.orgId}</h2>
          <div style={{ fontSize: 12, color: muted }}>
            Intent: <strong>{data.intent}</strong> · Role: {data.role} {!data.can_write ? "(read-only)" : ""}
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {INTENTS.map((it) => (
            <button
              key={it.id}
              type="button"
              disabled={loadingIntent !== null}
              onClick={() => switchIntent(it.id)}
              style={buttonStyle(dark, data.intent === it.id)}
            >
              {loadingIntent === it.id ? "..." : it.label}
            </button>
          ))}
        </div>
      </div>

      {has("kpi") && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 10 }}>
          {[
            ["Total SKUs", String(data.kpis.total_skus)],
            ["Low Stock Alerts", String(data.kpis.low_stock_skus)],
            ["Inventory Value", `$${data.kpis.total_inventory_value.toLocaleString()}`],
            ["Open POs", `${data.kpis.open_po_count} ($${data.kpis.open_po_value.toLocaleString()})`],
            ["Suppliers", String(data.kpis.active_suppliers)],
          ].map(([label, value]) => (
            <div key={label} style={cardStyle(dark)}>
              <div style={{ fontSize: 11, color: muted }}>{label}</div>
              <div style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>{value}</div>
            </div>
          ))}
        </div>
      )}

      {has("low_stock") && (
        <div style={cardStyle(dark)}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8 }}>Low-Stock Reorder Queue</div>
          {data.low_stock_items.length === 0 ? (
            <div style={{ fontSize: 12, color: muted }}>All SKUs are above reorder points.</div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ borderBottom: `1px solid ${border}`, textAlign: "left", color: muted }}>
                  <th style={{ padding: "6px 4px" }}>SKU</th>
                  <th style={{ padding: "6px 4px" }}>Supplier</th>
                  <th style={{ padding: "6px 4px", textAlign: "right" }}>On Hand / Reorder Pt</th>
                  <th style={{ padding: "6px 4px", textAlign: "right" }}>Suggested Qty</th>
                </tr>
              </thead>
              <tbody>
                {data.low_stock_items.map((item) => (
                  <tr key={item.sku} style={{ borderBottom: `1px solid ${border}` }}>
                    <td style={{ padding: "6px 4px" }}><strong>{item.sku}</strong> — {item.name}</td>
                    <td style={{ padding: "6px 4px" }}>{item.supplier_name}</td>
                    <td style={{ padding: "6px 4px", textAlign: "right" }}>
                      <span style={badgeStyle("warn")}>{item.on_hand} / {item.reorder_point}</span>
                    </td>
                    <td style={{ padding: "6px 4px", textAlign: "right", fontWeight: 600 }}>{item.reorder_qty}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {has("po_pipeline") && (
        <div style={cardStyle(dark)}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8 }}>Purchase Order Pipeline</div>
          {data.po_pipeline.length === 0 ? (
            <div style={{ fontSize: 12, color: muted }}>No purchase orders recorded yet.</div>
          ) : (
            <div style={{ display: "grid", gap: 6 }}>
              {data.po_pipeline.map((po) => (
                <div key={po.po_id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "6px 0", borderBottom: `1px solid ${border}` }}>
                  <span><strong>{po.po_id}</strong> · {po.supplier_name}</span>
                  <span>
                    <span style={badgeStyle(po.status === "received" ? "ok" : "warn")}>{po.status}</span>{" "}
                    <strong>${po.total_cost.toLocaleString()}</strong>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {has("supplier_breakdown") && (
        <div style={cardStyle(dark)}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8 }}>Supplier Stock Value &amp; Lead Times</div>
          <div style={{ display: "grid", gap: 6 }}>
            {data.supplier_breakdown.map((s) => (
              <div key={s.supplier_name} style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                <span>{s.supplier_name} ({s.sku_count} SKUs · {s.lead_time_days}d lead)</span>
                <strong>${s.inventory_value.toLocaleString()}</strong>
              </div>
            ))}
          </div>
        </div>
      )}

      {has("insights") && data.insights.length > 0 && (
        <div style={cardStyle(dark)}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8 }}>Grounded Supplier Terms &amp; Return Rules</div>
          {data.insights.map((ins) => (
            <div key={ins.citation} style={{ fontSize: 12, marginBottom: 8 }}>
              <div style={{ fontWeight: 600 }}>{ins.citation}</div>
              <div style={{ color: muted }}>{ins.excerpt}</div>
            </div>
          ))}
        </div>
      )}

      {has("events_pulse") && (
        <div style={cardStyle(dark)}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 6 }}>
            Live Ops Pulse (PO Draft Items: {data.draft_item_count})
          </div>
          {data.recent_events.length === 0 ? (
            <div style={{ fontSize: 12, color: muted }}>No recent stock.low, po.approved, or delivery.received events.</div>
          ) : (
            <div style={{ display: "grid", gap: 4, fontSize: 12 }}>
              {data.recent_events.slice(0, 5).map((e, i) => (
                <div key={i} style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>{e.event_type}</span>
                  <span style={{ color: muted }}>{e.delivery_status}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<InventoryDashboardApp />);
