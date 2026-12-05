import React from "react";
import { createRoot } from "react-dom/client";
import { useMcpWidget, badgeStyle, cardStyle } from "./shared.js";

interface PlanUsagePayload {
  orgId: string;
  role: string;
  can_upgrade: boolean;
  monetization_enabled: boolean;
  plan: {
    plan_id: string;
    name: string;
    monthly_price_usd: number;
    monthly_call_limit: number;
    max_import_rows: number;
    description: string;
  };
  status: string;
  usage: {
    month: string;
    used: number;
    limit: number;
    remaining: number;
    resets_at: string;
  };
  upgrade_note?: string;
}

function PlanUsageApp() {
  const { data, theme } = useMcpWidget<PlanUsagePayload>("Stockroom Inventory Plan & Usage");
  if (!data) {
    return <div style={{ padding: 16, fontFamily: "system-ui, sans-serif" }}>Loading company billing plan...</div>;
  }

  const dark = theme === "dark";
  const fg = dark ? "#f3f4f6" : "#111827";
  const muted = dark ? "#9ca3af" : "#6b7280";
  const pct = Math.min(100, Math.round((data.usage.used / Math.max(1, data.usage.limit)) * 100));

  return (
    <div style={{ fontFamily: "system-ui, -apple-system, sans-serif", color: fg, padding: 14 }}>
      <div style={{ ...cardStyle(dark), maxWidth: 480 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 16 }}>
              {data.plan.name} Plan (${data.plan.monthly_price_usd}/mo)
            </h2>
            <div style={{ fontSize: 12, color: muted }}>Company {data.orgId} · Role: {data.role}</div>
          </div>
          <span style={badgeStyle(data.status === "active" ? "ok" : "err")}>{data.status.toUpperCase()}</span>
        </div>

        <p style={{ fontSize: 12, color: muted, margin: "10px 0" }}>{data.plan.description}</p>

        <div style={{ fontSize: 12, marginBottom: 4 }}>
          Monthly Usage ({data.usage.month}): <strong>{data.usage.used} / {data.usage.limit}</strong> calls ({pct}%)
        </div>
        <div style={{ height: 10, borderRadius: 999, background: dark ? "#374151" : "#e5e7eb", overflow: "hidden" }}>
          <div
            style={{
              width: `${pct}%`,
              height: "100%",
              background: pct >= 90 ? "#dc2626" : pct >= 70 ? "#d97706" : "#2563eb",
            }}
          />
        </div>
        <div style={{ fontSize: 11, color: muted, marginTop: 6 }}>
          {data.usage.remaining} calls remaining · Resets {data.usage.resets_at.slice(0, 10)} · Bulk CSV cap: {data.plan.max_import_rows} rows
        </div>

        {data.upgrade_note && (
          <div style={{ marginTop: 12, fontSize: 12, padding: 8, borderRadius: 6, background: dark ? "#1f2937" : "#f3f4f6" }}>
            {data.upgrade_note}
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsageApp />);
