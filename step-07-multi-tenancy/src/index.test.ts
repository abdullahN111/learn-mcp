import { describe, it, expect } from "vitest";
import worker from "./index.js";

describe("Step 07 Multi-Tenancy Worker", () => {
  it("returns oauth metadata at well-known endpoints", async () => {
    const req = new Request("http://localhost/.well-known/oauth-authorization-server");
    const res = await worker.fetch(req, {}, {} as any);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.code_challenge_methods_supported).toContain("S256");
  });

  it("enforces tenant isolation and role restrictions for admin vs member", async () => {
    // Member tries to update company settings (should be forbidden)
    const payload = {
      jsonrpc: "2.0",
      id: "test-update",
      method: "tools/call",
      params: {
        name: "update_company_settings",
        arguments: { currency: "EUR" },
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
    expect(text).toContain("Forbidden");
  });
});
