import { describe, it, expect } from "vitest";
import worker from "./index.js";

describe("Step 04 Auth & Discovery Worker", () => {
  it("returns 200 JSON for /.well-known/oauth-protected-resource", async () => {
    const req = new Request("http://localhost/.well-known/oauth-protected-resource", {
      method: "GET",
      headers: { "Host": "localhost" },
    });
    const res = await worker.fetch(req, {}, {} as any);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.resource).toBeDefined();
    expect(data.authorization_servers).toBeDefined();
  });

  it("returns 200 JSON with OAuth capabilities for /.well-known/oauth-authorization-server", async () => {
    const req = new Request("http://localhost/.well-known/oauth-authorization-server", {
      method: "GET",
      headers: { "Host": "localhost" },
    });
    const res = await worker.fetch(req, {}, {} as any);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.code_challenge_methods_supported).toContain("S256");
    expect(data.response_types_supported).toContain("code");
    expect(data.grant_types_supported).toContain("authorization_code");
    expect(data.grant_types_supported).toContain("refresh_token");
  });

  it("supports dynamic client registration at /api/auth/oauth2/register", async () => {
    const req = new Request("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Host": "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude Desktop", redirect_uris: ["https://claude.ai/callback"] }),
    });
    const res = await worker.fetch(req, {}, {} as any);
    expect([200, 201].includes(res.status)).toBe(true);
    const data = await res.json() as any;
    expect(data.client_id).toBeDefined();
  });

  it("returns 401 with resource_metadata in WWW-Authenticate when Authorization header is missing on /mcp", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "Host": "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const res = await worker.fetch(req, {}, {} as any);
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("WWW-Authenticate");
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("resource_metadata");
  });

  it("allows admin user to call admin tools and create/list notes", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: { title: "Admin Secret Note", content: "Top secret admin content" },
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
    expect(text).toContain("Admin Secret Note");
  });
});
