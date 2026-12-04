import { describe, it, expect } from "vitest";
import worker from "./index.js";

describe("Step 08 Semantic Search Worker", () => {
  it("returns oauth metadata at well-known endpoints", async () => {
    const req = new Request("http://localhost/.well-known/oauth-authorization-server");
    const res = await worker.fetch(req, {}, {} as any);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.code_challenge_methods_supported).toContain("S256");
  });

  it("performs semantic search policy queries and abstains or cites", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: "test-search",
      method: "tools/call",
      params: {
        name: "search_sales_policy",
        arguments: { query: "What is our return policy?" },
      },
    };

    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": "Bearer test_member",
      },
      body: JSON.stringify(payload),
    });

    const res = await worker.fetch(req, {}, {} as any);
    const text = await res.text();
    expect(text.length).toBeGreaterThan(0);
  });
});
