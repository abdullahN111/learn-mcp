import { signAccessToken } from "./auth.js";
import { beforeEach, describe, it, expect } from "vitest";
import worker, {
  companyPlaybookUri,
  InMemoryUserStateNamespace,
  ORDERS_TABLE_URI,
  resetFallbackUserStates,
  resetTestPlaybooks,
  SHARED_SKILL_URI,
  tenantObjectName,
} from "./index.js";
import { DRAFT_TTL_MS, MAX_WRITES_PER_MINUTE } from "./user-state.js";

interface CallOptions {
  token?: string;
  env?: Record<string, any>;
  modern2026?: boolean;
}


const TEST_AUTH_SECRET = "test-better-auth-secret-32-bytes-minimum";
const TEST_IDENTITIES: Record<string, { userId: string; orgId: string; role: string; scope: string }> = {
  test_admin: { userId: "user_alice", orgId: "org_acme", role: "admin", scope: "sales:read sales:write sales:admin reports:read reports:write events:read events:write audit:read" },
  test_member: { userId: "user_bob", orgId: "org_acme", role: "member", scope: "sales:read sales:write reports:read reports:write events:read events:write" },
  test_staff: { userId: "user_bob", orgId: "org_acme", role: "staff", scope: "sales:read sales:write reports:read reports:write events:read events:write" },
  test_viewer: { userId: "user_viewer", orgId: "org_acme", role: "viewer", scope: "sales:read reports:read events:read" },
  test_enterprise: { userId: "user_ceo", orgId: "org_enterprise", role: "admin", scope: "sales:read sales:write sales:admin reports:read reports:write events:read events:write audit:read" },
  sess_acme_shared: { userId: "user_shared", orgId: "org_acme", role: "member", scope: "sales:read sales:write" },
  sess_ent_shared: { userId: "user_shared", orgId: "org_enterprise", role: "member", scope: "sales:read sales:write" },
};

function createDefaultTestD1(): D1Database {
  const rows = Object.values(TEST_IDENTITIES);
  return {
    prepare: () => ({
      bind: (userId: string, orgId: string) => ({
        first: async () => {
          const m = rows.find((r) => r.userId === userId && r.orgId === orgId);
          return m ? { organizationId: m.orgId, role: m.role } : null;
        },
      }),
    }),
  } as unknown as D1Database;
}

async function resolveTestBearerToken(
  token: string,
  baseOrigin: string,
  env: Record<string, any>
): Promise<string> {
  const id = TEST_IDENTITIES[token];
  if (!id) return token;
  return signAccessToken(env, {
    iss: baseOrigin,
    aud: `${baseOrigin}/mcp`,
    sub: id.userId,
    org_id: id.orgId,
    role: id.role,
    scope: id.scope,
  });
}

async function callMcp(
  method: string,
  params: Record<string, unknown> = {},
  options: CallOptions = {}
) {
  const rawToken = options.token ?? "test_admin";
  const testEnv: Record<string, any> = {
    BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
    DB: createDefaultTestD1(),
    ...((options as any).env ?? {}),
  };
  const token = await resolveTestBearerToken(rawToken, "http://localhost", testEnv);
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${await resolveTestBearerToken(token, "http://localhost", typeof testEnv !== "undefined" ? testEnv : { BETTER_AUTH_SECRET: TEST_AUTH_SECRET, DB: createDefaultTestD1() })}`,
  };

  let finalParams = params;
  if (options.modern2026) {
    headers["MCP-Protocol-Version"] = "2026-07-28";
    headers["Mcp-Method"] = method;
    finalParams = {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  }

  const req = new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: `req-${method}`, method, params: finalParams }),
  });

  const res = await worker.fetch(req, testEnv, {} as any);
  const text = await res.text();
  if (text.trim().startsWith("{")) {
    return { status: res.status, headers: res.headers, json: JSON.parse(text) };
  }
  const dataLine = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("data: ") && l.includes('"jsonrpc"'));
  return {
    status: res.status,
    headers: res.headers,
    json: dataLine ? JSON.parse(dataLine.slice("data: ".length)) : null,
    raw: text,
  };
}

function makeMockD1ForUsers(users: Record<string, { userId: string; orgId: string; role: string }>) {
  return {
    prepare: (sql: string) => ({
      bind: (arg: string) => ({
        first: async () => {
          if (sql.includes("FROM session")) {
            const match = users[arg];
            return match
              ? { userId: match.userId, expiresAt: new Date(Date.now() + 3600_000).toISOString() }
              : null;
          }
          if (sql.includes("FROM member")) {
            const match = Object.values(users).find((u) => u.userId === arg);
            return match ? { organizationId: match.orgId, role: match.role } : null;
          }
          return null;
        },
      }),
    }),
  };
}

describe("Step 11 Durable Objects (UserState) MCP Worker", () => {
  beforeEach(() => {
    resetTestPlaybooks();
    resetFallbackUserStates();
  });

  it("isolates Durable Objects by orgId + userId even when two companies share the same userId", async () => {
    const ns = new InMemoryUserStateNamespace();
    expect(tenantObjectName({ orgId: "org_acme", userId: "user_shared" })).toBe(
      "org:org_acme:user:user_shared"
    );
    expect(tenantObjectName({ orgId: "org_enterprise", userId: "user_shared" })).toBe(
      "org:org_enterprise:user:user_shared"
    );

    const dbA = makeMockD1ForUsers({
      sess_acme_shared: { userId: "user_shared", orgId: "org_acme", role: "member" },
    });
    const dbB = makeMockD1ForUsers({
      sess_ent_shared: { userId: "user_shared", orgId: "org_enterprise", role: "member" },
    });

    // Company A user_shared adds an item to their draft
    const addA = await callMcp(
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          customer_id: "cust_acme_1",
          items: [{ product_id: "prod_mouse", quantity: 3, unit_price: 29.99 }],
        },
      },
      { token: "sess_acme_shared", env: { DB: dbA, USER_STATE: ns } }
    );
    expect(addA.json.result.isError).toBeFalsy();

    // Company B user_shared (IDENTICAL userId!) must see an empty draft
    const viewB = await callMcp(
      "tools/call",
      { name: "view_draft", arguments: {} },
      { token: "sess_ent_shared", env: { DB: dbB, USER_STATE: ns } }
    );
    const dataB = JSON.parse(viewB.json.result.content[0].text);
    expect(dataB.has_draft).toBe(false);
    expect(dataB.draft).toBeNull();

    // Two distinct Durable Object instances were created
    expect(ns.objectNames().sort()).toEqual([
      "org:org_acme:user:user_shared",
      "org:org_enterprise:user:user_shared",
    ]);
  });

  it("builds a draft order over multiple calls, preserves it on submit error, and clears it only after save", async () => {
    const ns = new InMemoryUserStateNamespace();
    const env = { USER_STATE: ns };

    // Call 1: add first product
    const step1 = await callMcp(
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          items: [{ product_id: "prod_mouse", quantity: 2, unit_price: 29.99 }],
        },
      },
      { token: "test_admin", env }
    );
    expect(step1.json.result.isError).toBeFalsy();

    // Submitting without customer_id fails and preserves the draft
    const badSubmit1 = await callMcp(
      "tools/call",
      { name: "submit_draft", arguments: {} },
      { token: "test_admin", env }
    );
    expect(badSubmit1.json.result.isError).toBe(true);
    expect(badSubmit1.json.result.content[0].text).toContain("customer_id");

    // Call 2: set invalid customer + merge same product + add second product
    await callMcp(
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          customer_id: "invalid_cust_999",
          items: [
            { product_id: "prod_mouse", quantity: 1, unit_price: 29.99 },
            { product_id: "prod_keyboard", quantity: 1, unit_price: 89.99 },
          ],
          notes: "Rush delivery",
        },
      },
      { token: "test_admin", env }
    );

    // Submitting with invalid customer fails in Neon and preserves draft
    const badSubmit2 = await callMcp(
      "tools/call",
      { name: "submit_draft", arguments: {} },
      { token: "test_admin", env }
    );
    expect(badSubmit2.json.result.isError).toBe(true);
    expect(badSubmit2.json.result.content[0].text).toContain("draft was preserved");

    // View draft confirms items were merged (3 mice + 1 keyboard = 4 items, $179.96)
    const view1 = await callMcp(
      "tools/call",
      { name: "view_draft", arguments: {} },
      { token: "test_admin", env }
    );
    const draft1 = JSON.parse(view1.json.result.content[0].text);
    expect(draft1.has_draft).toBe(true);
    expect(draft1.item_count).toBe(4);
    expect(draft1.estimated_total).toBe(179.96);

    // Fix customer_id and submit cleanly
    await callMcp(
      "tools/call",
      { name: "add_to_draft", arguments: { customer_id: "cust_acme_northwind" } },
      { token: "test_admin", env }
    );

    const okSubmit = await callMcp(
      "tools/call",
      { name: "submit_draft", arguments: {} },
      { token: "test_admin", env }
    );
    expect(okSubmit.json.result.isError).toBeFalsy();
    const submitted = JSON.parse(okSubmit.json.result.content[0].text);
    expect(submitted.status).toBe("created");
    expect(submitted.draft_cleared).toBe(true);
    expect(submitted.total_amount).toBe(179.96);

    // Draft is now empty
    const viewAfter = await callMcp(
      "tools/call",
      { name: "view_draft", arguments: {} },
      { token: "test_admin", env }
    );
    expect(JSON.parse(viewAfter.json.result.content[0].text).has_draft).toBe(false);
  });

  it("enforces exact 20 writes/minute rate limit under truly simultaneous calls without blocking other users", async () => {
    const ns = new InMemoryUserStateNamespace();
    const env = { USER_STATE: ns };

    // Fire 25 truly simultaneous write-tool calls for user_bob (test_member)
    const burst = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        callMcp(
          "tools/call",
          {
            name: "add_to_draft",
            arguments: { notes: `Burst call ${i + 1}` },
          },
          { token: "test_member", env }
        )
      )
    );

    const succeeded = burst.filter((r) => !r.json.result?.isError);
    const blocked = burst.filter((r) => r.json.result?.isError === true);

    expect(succeeded).toHaveLength(MAX_WRITES_PER_MINUTE);
    expect(blocked).toHaveLength(5);

    for (const r of blocked) {
      expect(r.json.result.content[0].text).toContain("Rate limit exceeded");
      expect(r.json.result.structuredContent.rateLimited).toBe(true);
      expect(r.json.result.structuredContent.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }

    // Read-only view_draft still works even while write-limited
    const readWhileLimited = await callMcp(
      "tools/call",
      { name: "view_draft", arguments: {} },
      { token: "test_member", env }
    );
    expect(readWhileLimited.json.result.isError).toBeFalsy();

    // Another user (test_admin) in the same org is NOT rate-limited
    const otherUserWrite = await callMcp(
      "tools/call",
      { name: "add_to_draft", arguments: { notes: "Alice unaffected" } },
      { token: "test_admin", env }
    );
    expect(otherUserWrite.json.result.isError).toBeFalsy();
  });

  it("shares the 20/min budget across all write tools and refills cleanly after 60 seconds", async () => {
    let fakeNow = Date.parse("2026-04-01T15:00:00.000Z");
    const ns = new InMemoryUserStateNamespace(() => fakeNow);
    const env = { USER_STATE: ns };

    // Spend 19 writes via add_to_draft + 1 write via create_order = 20 total
    for (let i = 0; i < 19; i++) {
      const r = await callMcp(
        "tools/call",
        { name: "add_to_draft", arguments: { notes: `Step ${i}` } },
        { token: "test_admin", env }
      );
      expect(r.json.result.isError).toBeFalsy();
    }
    const twentieth = await callMcp(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customer_id: "cust_01",
          items: [{ product_id: "prod_mouse", quantity: 1, unit_price: 29.99 }],
        },
      },
      { token: "test_admin", env }
    );
    expect(twentieth.json.result.isError).toBeFalsy();

    // 21st write via clear_draft must be rate-limited immediately
    const twentyFirst = await callMcp(
      "tools/call",
      { name: "clear_draft", arguments: {} },
      { token: "test_admin", env }
    );
    expect(twentyFirst.json.result.isError).toBe(true);
    expect(twentyFirst.json.result.structuredContent.rateLimited).toBe(true);

    // Advance clock past the 60s sliding window -> writes succeed again
    fakeNow += 61_000;
    const afterRefill = await callMcp(
      "tools/call",
      { name: "clear_draft", arguments: {} },
      { token: "test_admin", env }
    );
    expect(afterRefill.json.result.isError).toBeFalsy();
  });

  it("clears drafts left untouched for 24 hours via Durable Object alarm and cancels alarm on clear_draft", async () => {
    let fakeNow = Date.parse("2026-04-01T12:00:00.000Z");
    const ns = new InMemoryUserStateNamespace(() => fakeNow);
    const env = { USER_STATE: ns };
    const objName = tenantObjectName({ orgId: "org_acme", userId: "user_alice" });

    // Creating a draft schedules an alarm 24 hours later
    await callMcp(
      "tools/call",
      { name: "add_to_draft", arguments: { customer_id: "cust_01", notes: "Initial draft" } },
      { token: "test_admin", env }
    );
    expect(await ns.getAlarm(objName)).toBe(fakeNow + DRAFT_TTL_MS);

    // If alarm runs early (after 12 hours), draft is preserved and alarm stays scheduled
    fakeNow += 12 * 60 * 60 * 1000;
    await ns.getInstance(objName)!.alarm();
    const stillThere = await callMcp(
      "tools/call",
      { name: "view_draft", arguments: {} },
      { token: "test_admin", env }
    );
    expect(JSON.parse(stillThere.json.result.content[0].text).has_draft).toBe(true);

    // After 24+ hours of inactivity, alarm clears the stale draft
    fakeNow += 13 * 60 * 60 * 1000;
    await ns.getInstance(objName)!.alarm();
    const expired = await callMcp(
      "tools/call",
      { name: "view_draft", arguments: {} },
      { token: "test_admin", env }
    );
    expect(JSON.parse(expired.json.result.content[0].text).has_draft).toBe(false);

    // clear_draft also cancels the alarm immediately
    await callMcp(
      "tools/call",
      { name: "add_to_draft", arguments: { notes: "Temp draft" } },
      { token: "test_admin", env }
    );
    expect(await ns.getAlarm(objName)).not.toBeNull();
    await callMcp("tools/call", { name: "clear_draft", arguments: {} }, { token: "test_admin", env });
    expect(await ns.getAlarm(objName)).toBeNull();
  });

  it("preserves Step 08-10 tools, Skills over MCP cross-tenant isolation, MCP Apps widgets, and OAuth security", async () => {
    // OAuth discovery & DCR
    const metaRes = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-authorization-server"),
      {},
      {} as any
    );
    expect(metaRes.status).toBe(200);

    // Tools list includes all 12 tools (Step 08 + 09 + 10 + 11)
    const toolsRes = await callMcp("tools/list", {}, { token: "test_admin" });
    const names = toolsRes.json.result.tools.map((t: any) => t.name);
    for (const expected of [
      "add_to_draft",
      "view_draft",
      "clear_draft",
      "submit_draft",
      "list_orders",
      "get_sales_summary",
      "open_order_form",
      "create_order",
      "update_company_playbook",
      "search_sales_policy",
      "find_products",
      "add_policy_document",
    ]) {
      expect(names).toContain(expected);
    }

    // Skills over MCP private caching + cross-tenant isolation preserved
    const acmeSkills = await callMcp("skills/list", {}, { token: "test_member", modern2026: true });
    expect(acmeSkills.json.result.cacheScope).toBe("private");
    expect(acmeSkills.headers.get("Cache-Control")).toBe("private, no-store");
    expect(acmeSkills.json.result.skills.map((s: any) => s.uri)).toContain(SHARED_SKILL_URI);

    const crossGet = await callMcp(
      "skills/get",
      { uri: companyPlaybookUri("org_enterprise") },
      { token: "test_admin", modern2026: true }
    );
    expect(crossGet.json.error?.code).toBe(-32602);

    // MCP Apps UI resource preserved
    const uiRead = await callMcp("resources/read", { uri: ORDERS_TABLE_URI }, { token: "test_admin" });
    expect(uiRead.json.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");

    // Step 08 semantic search preserved
    const policy = await callMcp(
      "tools/call",
      { name: "search_sales_policy", arguments: { query: "return policy" } },
      { token: "test_member" }
    );
    expect(policy.json.result.isError).toBeFalsy();
  });
});

describe("step-11-durable-objects Better Auth Hardening", () => {
  it("rejects hardcoded static test tokens (test_admin, test_enterprise) with 401 and renders password login", async () => {
    const env = { BETTER_AUTH_SECRET: TEST_AUTH_SECRET, DB: createDefaultTestD1() };
    for (const bad of ["test_admin", "test_member", "test_viewer", "test_enterprise", "org_acme:alice:admin"]) {
      const res = await worker.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { Host: "localhost", "Content-Type": "application/json", Authorization: `Bearer ${bad}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        env,
        {} as any
      );
      expect(res.status).toBe(401);
    }
    const authPage = await worker.fetch(
      new Request("http://localhost/api/auth/oauth2/authorize?redirect_uri=https://chatgpt.com/cb&state=s1"),
      env,
      {} as any
    );
    expect(authPage.status).toBe(200);
    const html = await authPage.text();
    expect(html).toContain('type="email"');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('type="radio"');
  });
});
