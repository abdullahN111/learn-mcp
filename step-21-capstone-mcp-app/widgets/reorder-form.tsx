import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { useMcpWidget, cardStyle, buttonStyle } from "./shared.js";

interface SupplierOption {
  supplier_id: string;
  name: string;
  lead_time_days: number;
  payment_terms: string;
}

interface ProductOption {
  sku: string;
  supplier_id: string;
  name: string;
  unit_cost: number;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
}

interface ReorderFormPayload {
  orgId: string;
  can_write: boolean;
  suppliers: SupplierOption[];
  products: ProductOption[];
  suggested_sku?: string;
}

function ReorderFormApp() {
  const { data, theme, app } = useMcpWidget<ReorderFormPayload>("Stockroom Reorder Form");
  const [supplierId, setSupplierId] = useState("");
  const [sku, setSku] = useState("");
  const [qty, setQty] = useState(20);
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resultMsg, setResultMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    const pre = data.suggested_sku
      ? data.products.find((p) => p.sku === data.suggested_sku)
      : data.products.find((p) => p.on_hand <= p.reorder_point) ?? data.products[0];
    if (pre) {
      setSupplierId(pre.supplier_id);
      setSku(pre.sku);
      setQty(pre.reorder_qty);
    } else if (data.suppliers[0]) {
      setSupplierId(data.suppliers[0].supplier_id);
    }
  }, [data]);

  const supplierProducts = useMemo(
    () => (data?.products ?? []).filter((p) => p.supplier_id === supplierId),
    [data, supplierId]
  );

  const activeProduct = supplierProducts.find((p) => p.sku === sku) ?? supplierProducts[0];
  const estimatedTotal = activeProduct ? Number((activeProduct.unit_cost * Math.max(1, qty)).toFixed(2)) : 0;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!app || !activeProduct) return;
    setSubmitting(true);
    setResultMsg(null);
    try {
      const res = await app.callServerTool({
        name: "create_purchase_order",
        arguments: {
          supplier_id: supplierId,
          items: [{ sku: activeProduct.sku, quantity: qty }],
          notes: notes.trim() || `Reorder ${qty} × ${activeProduct.sku}`,
        },
      });
      const txt = (res?.content?.[0] as any)?.text || "Purchase order submitted for manager approval.";
      setResultMsg(txt);
    } catch (err) {
      setResultMsg(`Submission failed: ${String(err)}`);
    } finally {
      setSubmitting(false);
    }
  }

  if (!data) {
    return <div style={{ padding: 16, fontFamily: "system-ui, sans-serif" }}>Loading reorder form...</div>;
  }

  const dark = theme === "dark";
  const fg = dark ? "#f3f4f6" : "#111827";
  const muted = dark ? "#9ca3af" : "#6b7280";
  const border = dark ? "#374151" : "#d1d5db";
  const inputStyle: React.CSSProperties = {
    width: "100%",
    padding: "8px 10px",
    borderRadius: 6,
    border: `1px solid ${border}`,
    background: dark ? "#1f2937" : "#fff",
    color: fg,
    fontSize: 13,
    boxSizing: "border-box",
  };

  return (
    <div style={{ fontFamily: "system-ui, -apple-system, sans-serif", color: fg, padding: 14 }}>
      <div style={{ ...cardStyle(dark), maxWidth: 520 }}>
        <h2 style={{ margin: "0 0 4px", fontSize: 16 }}>Create Purchase Order ({data.orgId})</h2>
        <p style={{ margin: "0 0 14px", fontSize: 12, color: muted }}>
          Every new purchase order starts in <strong>pending_approval</strong> inside the durable manager approval workflow.
        </p>

        {!data.can_write ? (
          <div style={{ fontSize: 13, color: muted }}>
            Your current role is read-only. Ask stockroom staff or a manager to submit a purchase order.
          </div>
        ) : (
          <form onSubmit={handleSubmit} style={{ display: "grid", gap: 10 }}>
            <label style={{ fontSize: 12 }}>
              Supplier
              <select
                value={supplierId}
                onChange={(e) => {
                  const nextSup = e.target.value;
                  setSupplierId(nextSup);
                  const first = data.products.find((p) => p.supplier_id === nextSup);
                  if (first) {
                    setSku(first.sku);
                    setQty(first.reorder_qty);
                  }
                }}
                style={{ ...inputStyle, marginTop: 4 }}
              >
                {data.suppliers.map((s) => (
                  <option key={s.supplier_id} value={s.supplier_id}>
                    {s.name} ({s.lead_time_days}d lead · {s.payment_terms})
                  </option>
                ))}
              </select>
            </label>

            <label style={{ fontSize: 12 }}>
              SKU
              <select
                value={activeProduct?.sku ?? ""}
                onChange={(e) => {
                  setSku(e.target.value);
                  const found = supplierProducts.find((p) => p.sku === e.target.value);
                  if (found) setQty(found.reorder_qty);
                }}
                style={{ ...inputStyle, marginTop: 4 }}
              >
                {supplierProducts.map((p) => (
                  <option key={p.sku} value={p.sku}>
                    {p.sku} — {p.name} (On hand: {p.on_hand}, Cost: ${p.unit_cost})
                  </option>
                ))}
              </select>
            </label>

            <label style={{ fontSize: 12 }}>
              Quantity
              <input
                type="number"
                min={1}
                max={10000}
                value={qty}
                onChange={(e) => setQty(Math.max(1, Number(e.target.value) || 1))}
                style={{ ...inputStyle, marginTop: 4 }}
              />
            </label>

            <label style={{ fontSize: 12 }}>
              Warehouse Notes
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Urgent restock for Q1 demand..."
                style={{ ...inputStyle, marginTop: 4 }}
              />
            </label>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 6 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Estimated PO Total: ${estimatedTotal.toLocaleString()}</div>
              <button type="submit" disabled={submitting || !activeProduct} style={buttonStyle(dark, true)}>
                {submitting ? "Submitting..." : "Submit PO for Approval"}
              </button>
            </div>
          </form>
        )}

        {resultMsg && (
          <div style={{ marginTop: 12, padding: 10, borderRadius: 6, border: `1px solid ${border}`, fontSize: 12 }}>
            {resultMsg}
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderFormApp />);
