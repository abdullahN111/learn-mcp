import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { useMcpWidget, badgeStyle, cardStyle, buttonStyle } from "./shared.js";

interface InventoryRow {
  sku: string;
  name: string;
  category: string;
  supplier_id: string;
  supplier_name: string;
  warehouse_bin: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  unit_cost: number;
  stock_value: number;
  low_stock: boolean;
}

interface StockTablePayload {
  orgId: string;
  role: string;
  can_write: boolean;
  total_skus: number;
  low_stock_count: number;
  total_inventory_value: number;
  items: InventoryRow[];
}

function StockTableApp() {
  const { data, theme, app } = useMcpWidget<StockTablePayload>("Stockroom Stock Table");
  const [lowOnly, setLowOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const items = data?.items ?? [];
    return items.filter((r) => {
      if (lowOnly && !r.low_stock) return false;
      if (query.trim()) {
        const q = query.toLowerCase();
        return `${r.sku} ${r.name} ${r.category} ${r.supplier_name} ${r.warehouse_bin}`.toLowerCase().includes(q);
      }
      return true;
    });
  }, [data, lowOnly, query]);

  async function handleQuickDraft(row: InventoryRow) {
    if (!app) return;
    setStatusMsg(`Adding ${row.reorder_qty} × ${row.sku} to your PO draft...`);
    try {
      await app.callServerTool({
        name: "add_to_po_draft",
        arguments: { sku: row.sku, quantity: row.reorder_qty },
      });
      setStatusMsg(`Added ${row.reorder_qty} × ${row.sku} (${row.supplier_name}) to your PO draft.`);
    } catch (err) {
      setStatusMsg(`Could not add to draft: ${String(err)}`);
    }
  }

  if (!data) {
    return <div style={{ padding: 16, fontFamily: "system-ui, sans-serif" }}>Loading Stockroom inventory...</div>;
  }

  const dark = theme === "dark";
  const fg = dark ? "#f3f4f6" : "#111827";
  const muted = dark ? "#9ca3af" : "#6b7280";
  const border = dark ? "#374151" : "#e5e7eb";

  return (
    <div style={{ fontFamily: "system-ui, -apple-system, sans-serif", color: fg, padding: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17 }}>Stockroom Inventory ({data.orgId})</h2>
          <div style={{ fontSize: 12, color: muted }}>
            {data.total_skus} SKUs · {data.low_stock_count} low stock · Total value ${data.total_inventory_value.toLocaleString()}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter SKU, bin, supplier..."
            style={{
              padding: "6px 10px",
              borderRadius: 6,
              border: `1px solid ${border}`,
              background: dark ? "#1f2937" : "#fff",
              color: fg,
              fontSize: 12,
            }}
          />
          <button
            type="button"
            onClick={() => setLowOnly((v) => !v)}
            style={buttonStyle(dark, lowOnly)}
          >
            {lowOnly ? "Showing Low Stock" : "Low Stock Only"}
          </button>
        </div>
      </div>

      {statusMsg && (
        <div style={{ ...cardStyle(dark), padding: "8px 12px", marginBottom: 10, fontSize: 12 }}>
          {statusMsg}
        </div>
      )}

      <div style={{ overflowX: "auto", ...cardStyle(dark), padding: 0 }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
          <thead>
            <tr style={{ borderBottom: `1px solid ${border}`, textAlign: "left", color: muted }}>
              <th style={{ padding: "8px 10px" }}>SKU / Product</th>
              <th style={{ padding: "8px 10px" }}>Bin</th>
              <th style={{ padding: "8px 10px" }}>Supplier</th>
              <th style={{ padding: "8px 10px", textAlign: "right" }}>On Hand</th>
              <th style={{ padding: "8px 10px", textAlign: "right" }}>Reorder Pt</th>
              <th style={{ padding: "8px 10px" }}>Status</th>
              {data.can_write && <th style={{ padding: "8px 10px" }}>Action</th>}
            </tr>
          </thead>
          <tbody>
            {filtered.map((row) => (
              <tr key={row.sku} style={{ borderBottom: `1px solid ${border}` }}>
                <td style={{ padding: "8px 10px" }}>
                  <div style={{ fontWeight: 600 }}>{row.sku}</div>
                  <div style={{ color: muted }}>{row.name}</div>
                </td>
                <td style={{ padding: "8px 10px" }}>{row.warehouse_bin}</td>
                <td style={{ padding: "8px 10px" }}>{row.supplier_name}</td>
                <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: 600 }}>{row.on_hand}</td>
                <td style={{ padding: "8px 10px", textAlign: "right", color: muted }}>{row.reorder_point}</td>
                <td style={{ padding: "8px 10px" }}>
                  <span style={badgeStyle(row.low_stock ? "warn" : "ok")}>
                    {row.low_stock ? "LOW STOCK" : "OK"}
                  </span>
                </td>
                {data.can_write && (
                  <td style={{ padding: "8px 10px" }}>
                    <button
                      type="button"
                      onClick={() => handleQuickDraft(row)}
                      style={buttonStyle(dark, row.low_stock)}
                    >
                      + Draft ({row.reorder_qty})
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StockTableApp />);
