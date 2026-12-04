import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  extractErrorMessage,
  extractPayload,
  formatCurrency,
  useMcpApp,
} from "./shared.js";

interface CustomerOption {
  customer_id: string;
  name: string;
  email?: string;
  city?: string;
}

interface ProductOption {
  product_id: string;
  name: string;
  unit_price: number;
  description?: string;
}

interface OrderFormInitPayload {
  orgId: string;
  customers: CustomerOption[];
  products: ProductOption[];
  default_customer_id?: string;
}

interface OrderItemDraft {
  id: string;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface CreatedOrderResult {
  order_id: string;
  status: string;
  orgId?: string;
  customer_id?: string;
  total_amount?: number;
}

function makeDraftId(): string {
  return Math.random().toString(36).slice(2, 9);
}

function OrderFormApp() {
  const { app, data, loading, error, setError, superseded, safeArea } =
    useMcpApp<OrderFormInitPayload>("StockroomOrderForm", "stockroom-order-form");

  const customers = data?.customers ?? [];
  const products = data?.products ?? [];

  const [customerId, setCustomerId] = useState("");
  const [items, setItems] = useState<OrderItemDraft[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderResult | null>(null);

  useEffect(() => {
    if (!data) return;
    if (!customerId) {
      const firstCust = data.default_customer_id || data.customers[0]?.customer_id || "";
      setCustomerId(firstCust);
    }
    if (items.length === 0) {
      const firstProd = data.products[0];
      setItems([
        {
          id: makeDraftId(),
          product_id: firstProd?.product_id || "",
          quantity: 1,
          unit_price: Number(firstProd?.unit_price ?? 0),
        },
      ]);
    }
  }, [data]);

  const orderTotal = useMemo(
    () => items.reduce((sum, it) => sum + Number(it.quantity || 0) * Number(it.unit_price || 0), 0),
    [items]
  );

  const handleProductChange = (rowId: string, productId: string) => {
    const matched = products.find((p) => p.product_id === productId);
    setItems((prev) =>
      prev.map((it) =>
        it.id === rowId
          ? {
              ...it,
              product_id: productId,
              unit_price: matched ? Number(matched.unit_price) : it.unit_price,
            }
          : it
      )
    );
  };

  const handleItemField = (rowId: string, field: "quantity" | "unit_price", raw: string) => {
    const val = field === "quantity" ? Math.max(1, parseInt(raw || "1", 10) || 1) : Math.max(0, Number(raw || 0));
    setItems((prev) => prev.map((it) => (it.id === rowId ? { ...it, [field]: val } : it)));
  };

  const handleAddLine = () => {
    const fallback = products[0];
    setItems((prev) => [
      ...prev,
      {
        id: makeDraftId(),
        product_id: fallback?.product_id || "",
        quantity: 1,
        unit_price: Number(fallback?.unit_price ?? 0),
      },
    ]);
  };

  const handleRemoveLine = (rowId: string) => {
    setItems((prev) => (prev.length > 1 ? prev.filter((it) => it.id !== rowId) : prev));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!app || superseded) return;

    const trimmedCustomer = customerId.trim();
    if (!trimmedCustomer) {
      setError("Please select or enter a customer.");
      return;
    }

    const validItems = items
      .filter((it) => it.product_id.trim().length > 0 && it.quantity >= 1 && it.unit_price > 0)
      .map((it) => ({
        product_id: it.product_id.trim(),
        quantity: it.quantity,
        unit_price: it.unit_price,
      }));

    if (validItems.length === 0) {
      setError("Add at least one line item with a product, quantity >= 1, and positive price.");
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      // Call the create_order MCP tool back through the host (re-authenticated on server)
      const res: any = await app.callServerTool({
        name: "create_order",
        arguments: {
          customer_id: trimmedCustomer,
          items: validItems,
        },
      });

      if (res?.isError) {
        setError(extractErrorMessage(res));
        return;
      }

      const created = extractPayload<CreatedOrderResult>(res);
      if (created?.order_id) {
        setCreatedOrder({
          ...created,
          total_amount: created.total_amount ?? orderTotal,
          customer_id: created.customer_id ?? trimmedCustomer,
        });
        app.updateModelContext?.({
          content: [
            {
              type: "text",
              text: `OrderForm created order ${created.order_id} for customer ${trimmedCustomer} totaling ${formatCurrency(created.total_amount ?? orderTotal)}.`,
            },
          ],
        });
      } else {
        setError("Order created, but response could not be parsed.");
      }
    } catch (err: any) {
      setError(err?.message || "Failed to submit order.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleShareToChat = () => {
    if (!app || superseded || !createdOrder) return;
    app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `I just submitted order ${createdOrder.order_id} for customer ${createdOrder.customer_id} (${formatCurrency(createdOrder.total_amount)}). Please confirm it appears in our latest orders.`,
        },
      ],
    });
  };

  const handleReset = () => {
    setCreatedOrder(null);
    setError(null);
    const firstProd = products[0];
    setItems([
      {
        id: makeDraftId(),
        product_id: firstProd?.product_id || "",
        quantity: 1,
        unit_price: Number(firstProd?.unit_price ?? 0),
      },
    ]);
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
            <h2>New Sales Order</h2>
            {data?.orgId && <span className="badge">{data.orgId}</span>}
          </div>
          <p className="widget-subtitle">Creates a transactional order for your signed-in company</p>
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
        </div>
      ) : createdOrder ? (
        <div className="success-card" role="status" aria-live="polite">
          <div className="success-title">Order Created</div>
          <p className="widget-subtitle">
            Order <span className="mono strong">{createdOrder.order_id}</span> was saved for customer{" "}
            <span className="mono">{createdOrder.customer_id}</span> · Total{" "}
            <strong>{formatCurrency(createdOrder.total_amount)}</strong>
          </p>
          <div className="action-group" style={{ marginTop: 12 }}>
            <button type="button" className="btn btn-primary" onClick={handleShareToChat} disabled={superseded}>
              Post to Chat
            </button>
            <button type="button" className="btn btn-secondary" onClick={handleReset} disabled={superseded}>
              Create Another Order
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="order-form">
          <div className="form-field">
            <label htmlFor="customer-select">Customer</label>
            {customers.length > 0 ? (
              <select
                id="customer-select"
                className="input"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                disabled={submitting || superseded}
              >
                {customers.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {c.name} ({c.customer_id}){c.city ? ` · ${c.city}` : ""}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="customer-select"
                type="text"
                className="input"
                placeholder="Enter customer ID (e.g. cust_acme_1)"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                disabled={submitting || superseded}
                required
              />
            )}
          </div>

          <div className="form-section">
            <div className="section-head">
              <label>Line Items</label>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleAddLine}
                disabled={submitting || superseded}
              >
                + Add Item
              </button>
            </div>

            <div className="line-items">
              {items.map((item, idx) => (
                <div key={item.id} className="line-item-row">
                  <div className="line-product">
                    {products.length > 0 ? (
                      <select
                        className="input"
                        aria-label={`Product for line ${idx + 1}`}
                        value={item.product_id}
                        onChange={(e) => handleProductChange(item.id, e.target.value)}
                        disabled={submitting || superseded}
                      >
                        {products.map((p) => (
                          <option key={p.product_id} value={p.product_id}>
                            {p.name} ({formatCurrency(p.unit_price)})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        className="input"
                        placeholder="Product ID"
                        aria-label={`Product ID for line ${idx + 1}`}
                        value={item.product_id}
                        onChange={(e) => handleProductChange(item.id, e.target.value)}
                        disabled={submitting || superseded}
                        required
                      />
                    )}
                  </div>
                  <input
                    type="number"
                    className="input qty-input"
                    min={1}
                    step={1}
                    aria-label={`Quantity for line ${idx + 1}`}
                    value={item.quantity}
                    onChange={(e) => handleItemField(item.id, "quantity", e.target.value)}
                    disabled={submitting || superseded}
                  />
                  <input
                    type="number"
                    className="input price-input"
                    min={0.01}
                    step={0.01}
                    aria-label={`Unit price for line ${idx + 1}`}
                    value={item.unit_price}
                    onChange={(e) => handleItemField(item.id, "unit_price", e.target.value)}
                    disabled={submitting || superseded}
                  />
                  <div className="line-subtotal">
                    {formatCurrency(item.quantity * item.unit_price)}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-label={`Remove line ${idx + 1}`}
                    onClick={() => handleRemoveLine(item.id)}
                    disabled={items.length <= 1 || submitting || superseded}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="footer-bar spread">
            <div>
              <div className="kpi-label">Estimated Total</div>
              <div className="total-figure">{formatCurrency(orderTotal)}</div>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || superseded}
            >
              {submitting ? "Submitting…" : "Submit Order"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<OrderFormApp />);
}
