import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  extractErrorMessage,
  extractPayload,
  formatCurrency,
  formatDate,
  toBase64,
  useMcpApp,
} from "./shared.js";

interface OrderRow {
  order_id: string;
  customer_id: string;
  customer_name?: string;
  order_date: string;
  item_count?: number;
  total_amount?: number;
}

interface OrdersPayload {
  orgId: string;
  orders: OrderRow[];
  next_cursor: string | null;
  has_more?: boolean;
  truncated?: number;
}

type SortKey = "order_id" | "customer_name" | "order_date" | "item_count" | "total_amount";

function OrdersTableApp() {
  const { app, data, setData, loading, error, setError, superseded, safeArea } =
    useMcpApp<OrdersPayload>("StockroomOrdersTable", "stockroom-orders-table");

  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("order_date");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const orders = data?.orders ?? [];

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? orders.filter(
          (o) =>
            o.order_id.toLowerCase().includes(q) ||
            (o.customer_name || o.customer_id).toLowerCase().includes(q)
        )
      : orders;

    return [...list].sort((a, b) => {
      const av = a[sortKey] ?? "";
      const bv = b[sortKey] ?? "";
      if (sortKey === "total_amount" || sortKey === "item_count") {
        const diff = Number(av) - Number(bv);
        return sortDir === "asc" ? diff : -diff;
      }
      const cmp = String(av).localeCompare(String(bv));
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [orders, search, sortKey, sortDir]);

  const totalRevenue = useMemo(
    () => filtered.reduce((sum, o) => sum + Number(o.total_amount ?? 0), 0),
    [filtered]
  );

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir(key === "order_date" || key === "total_amount" ? "desc" : "asc");
    }
  };

  const handleRefresh = async () => {
    if (!app || superseded) return;
    setBusyAction("refresh");
    setError(null);
    setStatusMessage(null);
    try {
      const res: any = await app.callServerTool({
        name: "list_orders",
        arguments: { limit: 20 },
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
      } else {
        const payload = extractPayload<OrdersPayload>(res);
        if (payload) {
          setData(payload);
          setStatusMessage("Orders refreshed.");
        }
      }
    } catch (err: any) {
      setError(err?.message || "Failed to refresh orders.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoadMore = async () => {
    if (!app || superseded || !data?.next_cursor) return;
    setBusyAction("more");
    setError(null);
    try {
      const res: any = await app.callServerTool({
        name: "list_orders",
        arguments: { limit: 20, starting_after: data.next_cursor },
      });
      if (res?.isError) {
        setError(extractErrorMessage(res));
      } else {
        const next = extractPayload<OrdersPayload>(res);
        if (next) {
          const seen = new Set(orders.map((o) => o.order_id));
          const merged = [...orders, ...next.orders.filter((o) => !seen.has(o.order_id))];
          setData({
            ...next,
            orders: merged,
          });
          app.updateModelContext?.({
            content: [
              {
                type: "text",
                text: `Orders table now showing ${merged.length} orders for ${next.orgId}.`,
              },
            ],
          });
        }
      }
    } catch (err: any) {
      setError(err?.message || "Failed to load more orders.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleAskAboutOrder = (order: OrderRow) => {
    if (!app || superseded) return;
    app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Tell me more about order ${order.order_id} for ${order.customer_name || order.customer_id} (${formatCurrency(order.total_amount)}).`,
        },
      ],
    });
  };

  const handleExportCsv = () => {
    if (!app || superseded || filtered.length === 0) return;
    const header = ["order_id", "customer_id", "customer_name", "order_date", "item_count", "total_amount"];
    const lines = [
      header.join(","),
      ...filtered.map((o) =>
        [
          o.order_id,
          o.customer_id,
          `"${String(o.customer_name || "").replace(/"/g, '""')}"`,
          o.order_date,
          o.item_count ?? 0,
          Number(o.total_amount ?? 0).toFixed(2),
        ].join(",")
      ),
    ];
    app.downloadFile?.({
      name: `stockroom-orders-${data?.orgId || "export"}.csv`,
      mimeType: "text/csv",
      content: toBase64(lines.join("\n")),
    });
    setStatusMessage("CSV export requested.");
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
            <h2>Orders</h2>
            {data?.orgId && <span className="badge">{data.orgId}</span>}
          </div>
          <p className="widget-subtitle">
            {filtered.length} order{filtered.length === 1 ? "" : "s"} shown · Total{" "}
            <strong>{formatCurrency(totalRevenue)}</strong>
          </p>
        </div>
        <div className="action-group">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleExportCsv}
            disabled={filtered.length === 0 || superseded}
          >
            Export CSV
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleRefresh}
            disabled={busyAction !== null || superseded}
          >
            {busyAction === "refresh" ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      <div className="toolbar">
        <input
          type="search"
          className="input"
          placeholder="Filter by order ID or customer…"
          aria-label="Filter orders by ID or customer"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {data?.truncated ? (
        <div className="notice" role="status">
          Showing first {orders.length} rows ({data.truncated} additional rows omitted to stay within host payload budget).
        </div>
      ) : null}

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {statusMessage && (
        <div className="notice" role="status" aria-live="polite">
          {statusMessage}
        </div>
      )}

      {loading ? (
        <div className="skeleton-list" aria-busy="true">
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ) : filtered.length === 0 ? (
        <div className="empty-state">
          <p>No orders match your current filter for this company.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">
                  <button type="button" className="sort-btn" onClick={() => handleSort("order_id")}>
                    Order ID {sortKey === "order_id" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                  </button>
                </th>
                <th scope="col">
                  <button type="button" className="sort-btn" onClick={() => handleSort("customer_name")}>
                    Customer {sortKey === "customer_name" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                  </button>
                </th>
                <th scope="col">
                  <button type="button" className="sort-btn" onClick={() => handleSort("order_date")}>
                    Date {sortKey === "order_date" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                  </button>
                </th>
                <th scope="col" className="num">
                  <button type="button" className="sort-btn" onClick={() => handleSort("item_count")}>
                    Items {sortKey === "item_count" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                  </button>
                </th>
                <th scope="col" className="num">
                  <button type="button" className="sort-btn" onClick={() => handleSort("total_amount")}>
                    Total {sortKey === "total_amount" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                  </button>
                </th>
                <th scope="col" className="num">Action</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((order) => (
                <tr key={order.order_id}>
                  <td className="mono">{order.order_id}</td>
                  <td>
                    <div className="primary-cell">{order.customer_name || order.customer_id}</div>
                    {order.customer_name && <div className="sub-cell mono">{order.customer_id}</div>}
                  </td>
                  <td>{formatDate(order.order_date)}</td>
                  <td className="num">{order.item_count ?? 0}</td>
                  <td className="num strong">{formatCurrency(order.total_amount)}</td>
                  <td className="num">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => handleAskAboutOrder(order)}
                      disabled={superseded}
                    >
                      Inspect
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data?.has_more && data.next_cursor && (
        <div className="footer-bar">
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleLoadMore}
            disabled={busyAction !== null || superseded}
          >
            {busyAction === "more" ? "Loading…" : "Load More Orders"}
          </button>
        </div>
      )}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<OrdersTableApp />);
}
