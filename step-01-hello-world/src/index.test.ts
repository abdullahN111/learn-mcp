import { describe, it, expect } from "vitest";
import worker from "./index.js";

describe("Step 01 MCP Worker", () => {
  it("returns 404 for non-/mcp paths", async () => {
    const req = new Request("http://localhost/not-found", {
      headers: { "Host": "localhost" },
    });
    const res = await worker.fetch(req, {}, {} as any);
    expect(res.status).toBe(404);
  });

  it("handles concurrent requests to greet tool without state leaking", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User_${i}`);

    const promises = names.map(async (name) => {
      const payload = {
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: {
          name: "greet",
          arguments: { name },
        },
      };

      const req = new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Host": "localhost",
          "Content-Type": "application/json",
          "Accept": "application/json, text/event-stream",
        },
        body: JSON.stringify(payload),
      });

      const res = await worker.fetch(req, {}, {} as any);
      const text = await res.text();
      return { name, text };
    });

    const results = await Promise.all(promises);
    for (const { name, text } of results) {
      expect(text).toContain(`Hello, ${name}!`);
    }
  });
});
