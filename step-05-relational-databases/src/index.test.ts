import { describe, it, expect } from "vitest";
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

describe("Step 05 Relational Database MCP Server", () => {
  it("rejects hardcoded test_admin and missing Bearer tokens with 401", async () => {
    const env = { DB: createMockDb(), BETTER_AUTH_SECRET: TEST_SECRET };
    for (const auth of [undefined, "Bearer test_admin", "Bearer test_member"]) {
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

  it("describes the 3NF sales schema with a verified Better Auth token and ChatGPT Accept header", async () => {
    const env = { DB: createMockDb(), BETTER_AUTH_SECRET: TEST_SECRET };
    const origin = "https://learn-mcp-step-05.abddev.workers.dev";
    const token = await signAccessToken(env, {
      iss: origin,
      aud: `${origin}/mcp`,
      sub: "u_alice",
      org_id: "org_acme",
      role: "admin",
      scope: "mcp:tools",
    });

    const res = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-05.abddev.workers.dev",
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: "https://chatgpt.com",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "describe_schema", arguments: {} },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("order_items");
  });

  it("fails closed when HYPERDRIVE binding is missing (no fake mock_data fallback)", async () => {
    const env = { DB: createMockDb(), BETTER_AUTH_SECRET: TEST_SECRET };
    const origin = "https://learn-mcp-step-05.abddev.workers.dev";
    const token = await signAccessToken(env, {
      iss: origin,
      aud: `${origin}/mcp`,
      sub: "u_alice",
      org_id: "org_acme",
      role: "admin",
      scope: "mcp:tools",
    });

    const res = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { Host: "learn-mcp-step-05.abddev.workers.dev", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "answer_business_question", arguments: { question: "monthly_revenue" } },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    const text = await res.text();
    expect(text).toContain("HYPERDRIVE binding is not configured");
    expect(text).not.toContain("mock_data");
  });
});
