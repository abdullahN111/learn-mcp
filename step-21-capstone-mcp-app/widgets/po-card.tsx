import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useMcpWidget, badgeStyle, cardStyle, buttonStyle } from "./shared.js";

interface PoLine {
  sku: string;
  product_name?: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
}

interface PoCardPayload {
  orgId: string;
  role: string;
  can_approve: boolean;
  can_receive: boolean;
  po: {
    po_id: string;
    supplier_name: string;
    status: string;
    workflow_step: string;
    total_cost: number;
    notes: string;
    requested_by: string;
    approved_by: string | null;
    received_at: string | null;
    lines: PoLine[];
  };
}

function PurchaseOrderCardApp() {
  const { data, theme, app } = useMcpWidget<PoCardPayload>("Stockroom Purchase Order Card");
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!data?.po) {
    return <div style={{ padding: 16, fontFamily: "system-ui, sans-serif" }}>Loading purchase order...</div>;
  }

  const { po } = data;
  const dark = theme === "dark";
  const fg = dark ? "#f3f4f6" : "#111827";
  const muted = dark ? "#9ca3af" : "#6b7280";
  const border = dark ? "#374151" : "#e5e7eb";

  async function runAction(toolName: string, args: Record<string, unknown>) {
    if (!app) return;
    setBusy(true);
    setActionMsg(null);
    try {
      const res = await app.callServerTool({ name: toolName, arguments: args });
      setActionMsg((res?.content?.[0] as any)?.text || `Completed ${toolName}`);
    } catch (err) {
      setActionMsg(`Action failed: ${String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  const steps = ["pending_approval", "sent", "received"];
  const activeIdx = steps.indexOf(po.status);

  return (
    <div style={{ fontFamily: "system-ui, -apple-system, sans-serif", color: fg, padding: 14 }}>
      <div style={{ ...cardStyle(dark), maxWidth: 560 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 16 }}>PO {po.po_id}</h2>
            <div style={{ fontSize: 12, color: muted }}>
              {po.supplier_name} · Requested by {po.requested_by} · Company {data.orgId}
            </div>
          </div>
          <span style={badgeStyle(po.status === "received" ? "ok" : po.status === "cancelled" || po.status === "refused" ? "err" : "warn")}>
            {po.status.toUpperCase()}
          </span>
        </div>

        <div style={{ display: "flex", gap: 8, margin: "12px 0", fontSize: 11 }}>
          {steps.map((st, idx) => (
            <div
              key={st}
              style={{
                flex: 1,
                padding: "6px 8px",
                borderRadius: 6,
                textAlign: "center",
                border: `1px solid ${border}`,
                fontWeight: activeIdx >= idx ? 700 : 400,
                background: activeIdx >= idx ? (dark ? "#1d4ed8" : "#dbeafe") : "transparent",
              }}
            >
              {idx + 1}. {st.replace("_", " ")}
            </div>
          ))}
        </div>

        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, marginTop: 8 }}>
          <thead>
            <tr style={{ borderBottom: `1px solid ${border}`, textAlign: "left", color: muted }}>
              <th style={{ padding: "6px 4px" }}>SKU</th>
              <th style={{ padding: "6px 4px", textAlign: "right" }}>Qty</th>
              <th style={{ padding: "6px 4px", textAlign: "right" }}>Unit Cost</th>
              <th style={{ padding: "6px 4px", textAlign: "right" }}>Line Total</th>
            </tr>
          </thead>
          <tbody>
            {po.lines.map((l) => (
              <tr key={l.sku} style={{ borderBottom: `1px solid ${border}` }}>
                <td style={{ padding: "6px 4px" }}>{l.sku} {l.product_name ? `— ${l.product_name}` : ""}</td>
                <td style={{ padding: "6px 4px", textAlign: "right" }}>{l.quantity}</td>
                <td style={{ padding: "6px 4px", textAlign: "right" }}>${l.unit_cost.toFixed(2)}</td>
                <td style={{ padding: "6px 4px", textAlign: "right", fontWeight: 600 }}>${l.line_total.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 10, fontSize: 13, fontWeight: 700 }}>
          <span>Total Cost</span>
          <span>${po.total_cost.toLocaleString()}</span>
        </div>

        {po.notes && <div style={{ marginTop: 8, fontSize: 12, color: muted }}>Notes: {po.notes}</div>}

        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          {data.can_approve && po.status === "pending_approval" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => runAction("approve_purchase_order", { po_id: po.po_id, decision: "approve" })}
              style={buttonStyle(dark, true)}
            >
              Approve &amp; Send to Supplier
            </button>
          )}
          {data.can_receive && po.status === "sent" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => runAction("confirm_po_delivery", { po_id: po.po_id, packing_slip_ref: "DOCK-OK" })}
              style={buttonStyle(dark, true)}
            >
              Confirm Delivery Receipt
            </button>
          )}
        </div>

        {actionMsg && (
          <div style={{ marginTop: 10, padding: 8, borderRadius: 6, border: `1px solid ${border}`, fontSize: 12 }}>
            {actionMsg}
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PurchaseOrderCardApp />);
