import { describe, it, expect } from "vitest";
import worker from "./index.js";
import { signAccessToken } from "./auth.js";

const TEST_SECRET = "test-better-auth-secret-32-bytes-minimum";

function createMockDb() {
  return {
    prepare: () => ({
      bind: (userId: string, orgId: string) => ({
        first: async () =>
          userId === "u_alice" && orgId === "org_acme"
            ? { organizationId: "org_acme", role: "admin" }
            : userId === "u_bob" && orgId === "org_acme"
              ? { organizationId: "org_acme", role: "staff" }
              : null,
      }),
    }),
  } as unknown as D1Database;
}

describe("Step 08 Semantic Search pgvector Worker", () => {
  it("returns OAuth discovery metadata and rejects hardcoded test tokens with 401", async () => {
    const r = await worker.fetch(new Request("http://localhost/.well-known/oauth-authorization-server"), {}, {} as ExecutionContext);
    expect(r.status).toBe(200);
    const data = (await r.json()) as Record<string, unknown>;
    expect(data.code_challenge_methods_supported).toContain("S256");

    const env = { DB: createMockDb(), BETTER_AUTH_SECRET: TEST_SECRET };
    for (const tok of ["test_admin", "test_member", "test_enterprise"]) {
      const res = await worker.fetch(
        new Request("https://learn-mcp-step-08.abddev.workers.dev/mcp", {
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

  it("registers semantic search tools, fails closed without HYPERDRIVE, and blocks non-admin policy writes", async () => {
    const env = { DB: createMockDb(), BETTER_AUTH_SECRET: TEST_SECRET };
    const origin = "https://learn-mcp-step-08.abddev.workers.dev";
    const bobToken = await signAccessToken(env, {
      iss: origin,
      aud: `${origin}/mcp`,
      sub: "u_bob",
      org_id: "org_acme",
      role: "staff",
      scope: "mcp:tools",
    });

    const listRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-08.abddev.workers.dev",
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: "https://chatgpt.com",
          Authorization: `Bearer ${bobToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain("search_sales_policy");
    expect(listText).toContain("find_products");

    const forbidRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-08.abddev.workers.dev",
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "add_policy_document", arguments: { document_id: "doc1", text: "Unauthorized policy text here" } },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(await forbidRes.text()).toContain("Forbidden");

    const noDbRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-08.abddev.workers.dev",
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "search_sales_policy", arguments: { query: "What is our return policy?" } },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    const noDbText = await noDbRes.text();
    expect(noDbText).toContain("HYPERDRIVE binding is not configured");
    expect(noDbText).not.toContain("mock_semantic_search");
  });
});
