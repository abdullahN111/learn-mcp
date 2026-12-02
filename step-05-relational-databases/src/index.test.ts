import { describe, it, expect } from "vitest";
import worker from "./index.js";

describe("Step 05 Relational Databases & Neon Sales Tools Worker", () => {
  it("describes the sales schema", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "describe_schema",
        arguments: {},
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
    expect(text).toContain("customers");
    expect(text).toContain("orders");
  });

  it("answers business questions", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "answer_business_question",
        arguments: { question: "monthly_revenue" },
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
    expect(text).toContain("monthly_revenue");
  });

  it("compares designs", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "compare_designs",
        arguments: { question: "top_products" },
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
    expect(text).toContain("normalized_3nf");
  });
});
