import { describe, it, expect } from "vitest";
import worker from "./index.js";
import { signAccessToken } from "./auth.js";

const TEST_SECRET = "test-better-auth-secret-32-bytes-minimum";

function createMockKv() {
  const store = new Map<string, string>();
  return {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => {
      store.set(k, v);
    },
    delete: async (k: string) => {
      store.delete(k);
    },
    list: async ({ prefix = "" }: { prefix?: string } = {}) => ({
      keys: Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    }),
  } as unknown as KVNamespace;
}

function createMockDb(members: Array<{ userId: string; orgId: string; role: string; email: string; name: string }>) {
  return {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => {
          if (sql.includes("FROM member WHERE userId")) {
            const found = members.find((m) => m.userId === args[0] && m.orgId === args[1]);
            return found ? { organizationId: found.orgId, role: found.role } : null;
          }
          return null;
        },
        all: async () => {
          if (sql.includes("JOIN user")) {
            const rows = members
              .filter((m) => m.orgId === args[0])
              .map((m) => ({ userId: m.userId, name: m.name, email: m.email, role: m.role }));
            return { results: rows };
          }
          return { results: [] };
        },
        run: async () => ({ success: true }),
      }),
    }),
  } as unknown as D1Database;
}

describe("Step 04 Better Auth + Organization MCP Server", () => {
  it("exposes OAuth protected-resource and authorization-server metadata", async () => {
    const r1 = await worker.fetch(new Request("http://localhost/.well-known/oauth-protected-resource"), {}, {} as ExecutionContext);
    expect(r1.status).toBe(200);
    const d1 = (await r1.json()) as Record<string, unknown>;
    expect(d1.resource).toBe("http://localhost/mcp");

    const r2 = await worker.fetch(new Request("http://localhost/.well-known/oauth-authorization-server"), {}, {} as ExecutionContext);
    expect(r2.status).toBe(200);
    const d2 = (await r2.json()) as Record<string, unknown>;
    expect(d2.code_challenge_methods_supported).toContain("S256");
  });

  it("renders a real email+password login page with no radio-button bypass", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/api/auth/oauth2/authorize?redirect_uri=https://claude.ai/callback&state=abc"),
      { DB: createMockDb([]), BETTER_AUTH_SECRET: TEST_SECRET },
      {} as ExecutionContext
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('type="email"');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('type="radio"');
  });

  it("rejects missing token, hardcoded test_admin, and org:user:role spoofing with 401", async () => {
    const env = { DB: createMockDb([]), NOTES: createMockKv(), BETTER_AUTH_SECRET: TEST_SECRET };
    for (const auth of [undefined, "Bearer test_admin", "Bearer test_member", "Bearer org_acme:alice:admin"]) {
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
      expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata");
    }
  });

  it("supports ChatGPT CORS preflight and Accept: application/json", async () => {
    const opt = await worker.fetch(
      new Request("http://localhost/mcp", { method: "OPTIONS", headers: { Origin: "https://chatgpt.com" } }),
      {},
      {} as ExecutionContext
    );
    expect(opt.status).toBe(204);
    expect(opt.headers.get("Access-Control-Allow-Origin")).toBe("https://chatgpt.com");
  });

  it("enforces role checks and per-company isolation using verified Better Auth JWTs", async () => {
    const members = [
      { userId: "u_alice", orgId: "org_acme", role: "admin", email: "alice@acme.example.com", name: "Alice" },
      { userId: "u_bob", orgId: "org_acme", role: "staff", email: "bob@acme.example.com", name: "Bob" },
      { userId: "u_ent", orgId: "org_enterprise", role: "admin", email: "ceo@enterprise.example.com", name: "Elena" },
    ];
    const env = { DB: createMockDb(members), NOTES: createMockKv(), BETTER_AUTH_SECRET: TEST_SECRET };
    const origin = "https://learn-mcp-step-04.abddev.workers.dev";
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

    // Alice creates a note (with ChatGPT-style Accept: application/json and Origin)
    const createRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-04.abddev.workers.dev",
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: "https://chatgpt.com",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "create_note", arguments: { title: "Acme Q4 Plan", content: "Confidential" } },
        }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(createRes.status).toBe(200);
    expect(await createRes.text()).toContain("Acme Q4 Plan");

    // Admin can list company members from D1
    const adminRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { Host: "learn-mcp-step-04.abddev.workers.dev", "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_company_members", arguments: {} } }),
      }),
      env,
      {} as ExecutionContext
    );
    const adminText = await adminRes.text();
    expect(adminText).toContain("alice@acme.example.com");
    expect(adminText).not.toContain("ceo@enterprise.example.com");

    // Staff cannot call list_company_members
    const staffRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { Host: "learn-mcp-step-04.abddev.workers.dev", "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_company_members", arguments: {} } }),
      }),
      env,
      {} as ExecutionContext
    );
    expect(await staffRes.text()).toContain("Forbidden");
  });
});
