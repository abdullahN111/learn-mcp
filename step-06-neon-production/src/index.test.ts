import { describe, it, expect } from "vitest";
import worker from "./index.js";

describe("Step 06 Neon Production & RLS Worker", () => {
  it("lists orders with RLS helper", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "list_orders",
        arguments: { limit: 5 },
      },
    };

    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": "Bearer test_admin",
      },
      body: JSON.stringify(payload),
    });

    const res = await worker.fetch(req, {}, {} as any);
    const text = await res.text();
    expect(text).toContain("Orders page");
  });

  it("gets sales summary", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "get_sales_summary",
        arguments: { group_by: "month" },
      },
    };

    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": "Bearer test_admin",
      },
      body: JSON.stringify(payload),
    });

    const res = await worker.fetch(req, {}, {} as any);
    const text = await res.text();
    expect(text).toContain("Sales summary by month");
  });

  it("creates a transactional order", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customer_id: "cust_1",
          items: [{ product_id: "prod_1", quantity: 2, unit_price: 29.99 }],
        },
      },
    };

    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": "Bearer test_admin",
      },
      body: JSON.stringify(payload),
    });

    const res = await worker.fetch(req, {}, {} as any);
    const text = await res.text();
    expect(text).toContain("Successfully created transactional order");
  });
});
