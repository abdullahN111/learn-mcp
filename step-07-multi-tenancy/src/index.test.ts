import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { tenantKey, tenantObjectName } from "./index.js";
import { signAccessToken } from "./auth.js";

const TEST_SECRET = "test-better-auth-secret-32-bytes-minimum";

function createMockDb(members: Array<{ userId: string; orgId: string; role: string }>) {
  return {
    prepare: () => ({
      bind: (userId: string, orgId: string) => ({
        first: async () => {
          const m = members.find((x) => x.userId === userId && x.orgId === orgId);
          return m ? { organizationId: m.orgId, role: m.role } : null;
        },
      }),
    }),
  } as unknown as D1Database;
}

describe("Step 07 Multi-Tenant Architecture MCP Server", () => {
  it("commits forced RLS migration file with USING and WITH CHECK", () => {
    const sql = fs.readFileSync(path.resolve(process.cwd(), "migrations/002_rls.sql"), "utf8");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("WITH CHECK");
  });

  it("prefixes tenant keys and Durable Object names with org:<orgId>", () => {
    const ctx = { orgId: "org_acme", userId: "u_alice", role: "admin", tier: "shared" as const, requestId: "req-1" };
    expect(tenantKey(ctx, "settings", "currency")).toBe("org:org_acme:settings:currency");
    expect(tenantObjectName(ctx)).toBe("org:org_acme:user:u_alice");
  });

  it("rejects test_admin, test_enterprise, org:user:role, and unknown tokens with 401", async () => {
    const env = { DB: createMockDb([]), BETTER_AUTH_SECRET: TEST_SECRET };
    for (const tok of ["test_admin", "test_member", "test_enterprise", "org_enterprise:ceo:admin", "unknown_garbage"]) {
      const res = await worker.fetch(
        new Request("https://learn-mcp-step-07.abddev.workers.dev/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        env,
        {} as ExecutionContext
      );
      expect(res.status).toBe(401);
    }
  });

  it("fails closed when HYPERDRIVE is absent (no fake mock_tenant_data) and enforces admin RBAC", async () => {
    const env = {
      DB: createMockDb([
        { userId: "u_alice", orgId: "org_acme", role: "admin" },
        { userId: "u_bob", orgId: "org_acme", role: "staff" },
      ]),
      BETTER_AUTH_SECRET: TEST_SECRET,
    };
    const origin = "https://learn-mcp-step-07.abddev.workers.dev";
    const aliceToken = await signAccessToken(env, {
      iss: origin,
      aud: `${origin}/mcp`,
      sub: "u_alice",
      org_id: "org_acme",
      role: "admin",
      scope: "mcp:tools admin",
    });
    const bobToken = await signAccessToken(env, {
      iss: origin,
      aud: `${origin}/mcp`,
      sub: "u_bob",
      org_id: "org_acme",
      role: "staff",
      scope: "mcp:tools",
    });

    const ordersRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-07.abddev.workers.dev",
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: "https://chatgpt.com",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_orders", arguments: { limit: 5 } } }),
      }),
      env,
      {} as ExecutionContext
    );
    const ordersText = await ordersRes.text();
    expect(ordersText).toContain("HYPERDRIVE binding is not configured");
    expect(ordersText).not.toContain("mock_tenant_data");

    const forbiddenRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { Host: "learn-mcp-step-07.abddev.workers.dev", "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "update_company_settings", arguments: { currency: "EUR" } } }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(await forbiddenRes.text()).toContain("Forbidden");
  });
});
