import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker from "./index.js";
import { signAccessToken } from "./auth.js";

const TEST_SECRET = "test-better-auth-secret-32-bytes-minimum";

function createMockDb() {
  return {
    prepare: () => ({
      bind: (userId: string, orgId: string) => ({
        first: async () => (userId === "u_alice" && orgId === "org_acme" ? { organizationId: "org_acme", role: "admin" } : null),
      }),
    }),
  } as unknown as D1Database;
}

describe("Step 06 Neon Production + Hyperdrive + RLS MCP Server", () => {
  it("commits forced row-level security migration with USING and WITH CHECK", () => {
    const sql = fs.readFileSync(path.resolve(process.cwd(), "migrations/002_rls.sql"), "utf8");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("WITH CHECK");
  });

  it("rejects hardcoded test_admin and unauthenticated calls with 401", async () => {
    const env = { DB: createMockDb(), BETTER_AUTH_SECRET: TEST_SECRET };
    for (const auth of [undefined, "Bearer test_admin", "Bearer org_acme:u:admin"]) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (auth) headers.Authorization = auth;
      const res = await worker.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(res.status).toBe(401);
    }
  });

  it("fails closed when HYPERDRIVE is absent (no mock fallback) and lists tools for verified caller", async () => {
    const env = { DB: createMockDb(), BETTER_AUTH_SECRET: TEST_SECRET };
    const origin = "https://learn-mcp-step-06.abddev.workers.dev";
    const token = await signAccessToken(env, {
      iss: origin,
      aud: `${origin}/mcp`,
      sub: "u_alice",
      org_id: "org_acme",
      role: "admin",
      scope: "mcp:tools",
    });

    const listRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-06.abddev.workers.dev",
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: "https://chatgpt.com",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(listRes.status).toBe(200);
    expect(await listRes.text()).toContain("create_order");

    const callRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { Host: "learn-mcp-step-06.abddev.workers.dev", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_orders", arguments: { limit: 5 } },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    const body = await callRes.text();
    expect(body).toContain("HYPERDRIVE binding is not configured");
    expect(body).not.toContain("mock_success");
  });
});
