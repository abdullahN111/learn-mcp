import { signAccessToken } from "./auth.js";
import { beforeEach, describe, it, expect } from "vitest";
import worker, {
  companyPlaybookUri,
  IMPORT_DLQ_NAME,
  IMPORT_QUEUE_NAME,
  InMemoryQueue,
  InMemoryUserStateNamespace,
  ORDERS_TABLE_URI,
  resetFallbackUserStates,
  resetTestImports,
  resetTestPlaybooks,
  SHARED_SKILL_URI,
  testImportStore,
} from "./index.js";
import type { OrderImportBatchMessage, QueueMessageLike } from "./imports.js";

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

function makeQueueMessage(
  id: string,
  body: OrderImportBatchMessage
): QueueMessageLike<OrderImportBatchMessage> & { acked: boolean; retried: boolean } {
  const msg = {
    id,
    body,
    acked: false,
    retried: false,
    ack() {
      msg.acked = true;
    },
    retry() {
      msg.retried = true;
    },
  };
  return msg;
}

function makeMutableMemberD1(initialMembers: Array<{ userId: string; orgId: string; role: string }>) {
  const members = [...initialMembers];
  return {
    members,
    db: {
      prepare: (_sql: string) => ({
        bind: (userId: string, orgId: string) => ({
          first: async () => {
            const found = members.find((m) => m.userId === userId && m.orgId === orgId);
            return found ? { organizationId: found.orgId, role: found.role } : null;
          },
        }),
      }),
    },
  };
}

describe("Step 12 Background Work with Cloudflare Queues", () => {
  beforeEach(() => {
    resetTestPlaybooks();
    resetFallbackUserStates();
    resetTestImports();
  });

  it("validates CSV headers, splits >50 rows into batches of 50 with tenant envelopes, and processes valid/invalid rows idempotently", async () => {
    const queue = new InMemoryQueue<OrderImportBatchMessage>();
    const ns = new InMemoryUserStateNamespace();
    const env = { ORDER_IMPORTS_QUEUE: queue, USER_STATE: ns };

    // Bad header is rejected before queueing
    const badHeader = await callMcp(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv: "foo,bar\n1,2" } },
      { token: "test_admin", env }
    );
    expect(badHeader.json.result.isError).toBe(true);
    expect(badHeader.json.result.content[0].text).toContain("missing required column");
    expect(queue.sent).toHaveLength(0);

    // Build 53 rows (51 valid + 1 bad qty + 1 cross-tenant customer) -> 2 batches (50 + 3)
    const lines = ["customer_id,product_id,quantity,unit_price,order_date"];
    for (let i = 1; i <= 51; i++) {
      lines.push(`cust_acme_northwind,prod_mouse,2,29.99,2026-03-01`);
    }
    lines.push(`cust_acme_northwind,prod_keyboard,-5,89.99,2026-03-01`); // row 52: bad qty
    lines.push(`cust_ent_apex,prod_mouse,1,29.99,2026-03-01`); // row 53: cross-tenant customer

    const startRes = await callMcp(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv: lines.join("\n") } },
      { token: "test_admin", env }
    );
    expect(startRes.json.result.isError).toBeFalsy();
    const started = JSON.parse(startRes.json.result.content[0].text);
    expect(started.status).toBe("queued");
    expect(started.total_rows).toBe(53);
    expect(started.batch_count).toBe(2);
    expect(queue.sent).toHaveLength(2);
    expect(queue.sent[0].rows).toHaveLength(50);
    expect(queue.sent[1].rows).toHaveLength(3);
    expect(queue.sent[0].tenant.orgId).toBe("org_acme");
    expect(queue.sent[0].tenant.userId).toBe("user_alice");

    // Consume both batches
    const batchMessages = queue.sent.map((m, idx) => makeQueueMessage(`msg-${idx}`, m));
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: batchMessages }, env, {} as any);
    expect(batchMessages.every((m) => m.acked)).toBe(true);

    // Deliver batch 0 a SECOND time (at-least-once retry) -> must NOT create duplicates or inflate counts!
    const retryMsg = makeQueueMessage("msg-0-retry", queue.sent[0]);
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [retryMsg] }, env, {} as any);
    expect(retryMsg.acked).toBe(true);
    expect(testImportStore.orders.size).toBe(51);

    // Check status as the starting user (user_alice / test_admin)
    const statusRes = await callMcp(
      "tools/call",
      { name: "get_import_status", arguments: { import_id: started.import_id } },
      { token: "test_admin", env }
    );
    const status = JSON.parse(statusRes.json.result.content[0].text);
    expect(status.finished).toBe(true);
    expect(status.status).toBe("completed_with_errors");
    expect(status.rows_done).toBe(51);
    expect(status.rows_failed).toBe(2);
    expect(status.sample_failures).toHaveLength(2);
    expect(status.sample_failures[0].row_number).toBe(52);
    expect(status.sample_failures[1].row_number).toBe(53);

    // Another user in the same org (test_member / user_bob) or another org (test_enterprise) cannot read Alice's import status
    const bobRead = await callMcp(
      "tools/call",
      { name: "get_import_status", arguments: { import_id: started.import_id } },
      { token: "test_member", env }
    );
    expect(bobRead.json.result.isError).toBe(true);

    const entRead = await callMcp(
      "tools/call",
      { name: "get_import_status", arguments: { import_id: started.import_id } },
      { token: "test_enterprise", env }
    );
    expect(entRead.json.result.isError).toBe(true);
  });

  it("refuses remaining batches mid-import when the starting user is removed or demoted in D1", async () => {
    const queue = new InMemoryQueue<OrderImportBatchMessage>();
    const ns = new InMemoryUserStateNamespace();
    const { members, db } = makeMutableMemberD1([
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env = { ORDER_IMPORTS_QUEUE: queue, USER_STATE: ns, DB: db };

    // Create 52 valid rows (2 batches: 50 + 2)
    const lines = ["customer_id,product_id,quantity,unit_price"];
    for (let i = 1; i <= 52; i++) {
      lines.push("cust_acme_northwind,prod_mouse,1,29.99");
    }

    const startRes = await callMcp(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv: lines.join("\n") } },
      { token: "test_member", env }
    );
    const { import_id } = JSON.parse(startRes.json.result.content[0].text);
    expect(queue.sent).toHaveLength(2);

    // Process batch 0 while user_bob is still a member -> 50 rows written
    const msg0 = makeQueueMessage("m0", queue.sent[0]);
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [msg0] }, env, {} as any);
    expect(msg0.acked).toBe(true);
    expect(testImportStore.orders.size).toBe(50);

    // MID-IMPORT: remove user_bob from org_acme in D1 (keep admin user_alice to inspect status)!
    members.splice(0, members.length, { userId: "user_alice", orgId: "org_acme", role: "admin" });

    // Process batch 1 -> consumer re-checks D1, refuses import, writes ZERO additional rows!
    const msg1 = makeQueueMessage("m1", queue.sent[1]);
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [msg1] }, env, {} as any);
    expect(msg1.acked).toBe(true);
    expect(testImportStore.orders.size).toBe(50);

    const removedCall = await callMcp("tools/call", { name: "get_import_status", arguments: { import_id } }, { token: "test_member", env });
    expect(removedCall.status).toBe(401);
    const status = Array.from(testImportStore.imports.values()).find((r) => r.import_id === import_id)!;
    expect(status.status).toBe("refused");
    expect(status.rows_done).toBe(50);
    expect(status.status_reason).toContain("no longer a member");
  });

  it("refuses remaining batches when the starting user is demoted to a read-only role mid-import", async () => {
    const queue = new InMemoryQueue<OrderImportBatchMessage>();
    const ns = new InMemoryUserStateNamespace();
    const { members, db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
    ]);
    const env = { ORDER_IMPORTS_QUEUE: queue, USER_STATE: ns, DB: db };

    const csv = "customer_id,product_id,quantity,unit_price\ncust_acme_northwind,prod_mouse,1,29.99";
    const startRes = await callMcp(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv } },
      { token: "test_admin", env }
    );
    const { import_id } = JSON.parse(startRes.json.result.content[0].text);

    // Demote user_alice to viewer before batch runs
    members[0].role = "viewer";

    const msg = makeQueueMessage("m-demoted", queue.sent[0]);
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [msg] }, env, {} as any);
    expect(msg.acked).toBe(true);
    expect(testImportStore.orders.size).toBe(0);

    const statusRes = await callMcp(
      "tools/call",
      { name: "get_import_status", arguments: { import_id } },
      { token: "test_admin", env }
    );
    const status = JSON.parse(statusRes.json.result.content[0].text);
    expect(status.status).toBe("refused");
    expect(status.status_reason).toContain("role 'viewer'");
  });

  it("handles dead-letter queue messages so exhausted imports still finish, and blocks cross-tenant envelope tampering", async () => {
    const queue = new InMemoryQueue<OrderImportBatchMessage>();
    const ns = new InMemoryUserStateNamespace();
    const env = { ORDER_IMPORTS_QUEUE: queue, USER_STATE: ns };

    const csv = [
      "customer_id,product_id,quantity,unit_price",
      "cust_acme_northwind,prod_mouse,1,29.99",
      "cust_acme_northwind,prod_keyboard,2,89.99",
    ].join("\n");

    const startRes = await callMcp(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv } },
      { token: "test_admin", env }
    );
    const { import_id } = JSON.parse(startRes.json.result.content[0].text);

    // Cross-tenant tampered envelope (pointing Acme's import_id at org_enterprise) must write nothing
    const tampered = makeQueueMessage("m-tamper", {
      ...queue.sent[0],
      tenant: { orgId: "org_enterprise", userId: "user_ceo", requestId: "req-tamper" },
    });
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [tampered] }, env, {} as any);
    expect(tampered.acked).toBe(true);
    expect(testImportStore.orders.size).toBe(0);

    // Simulate message exhausting retries and arriving on DLQ -> rows marked failed, import finishes!
    const dlqMsg = makeQueueMessage("m-dlq", queue.sent[0]);
    await worker.queue({ queue: IMPORT_DLQ_NAME, messages: [dlqMsg] }, env, {} as any);
    expect(dlqMsg.acked).toBe(true);

    const statusRes = await callMcp(
      "tools/call",
      { name: "get_import_status", arguments: { import_id } },
      { token: "test_admin", env }
    );
    const status = JSON.parse(statusRes.json.result.content[0].text);
    expect(status.finished).toBe(true);
    expect(status.status).toBe("failed");
    expect(status.rows_failed).toBe(2);
    expect(status.failure_summary[0].reason).toContain("dead-letter queue");
  });

  it("preserves Step 08-11 tools, Durable Object drafts, Skills over MCP, and MCP Apps widgets", async () => {
    const toolsRes = await callMcp("tools/list", {}, { token: "test_admin" });
    const names = toolsRes.json.result.tools.map((t: any) => t.name);
    for (const expected of [
      "bulk_import_orders",
      "get_import_status",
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

    // Skills over MCP private caching + cross-tenant isolation intact
    const acmeSkills = await callMcp("skills/list", {}, { token: "test_member", modern2026: true });
    expect(acmeSkills.json.result.cacheScope).toBe("private");
    expect(acmeSkills.json.result.skills.map((s: any) => s.uri)).toContain(SHARED_SKILL_URI);

    const crossGet = await callMcp(
      "skills/get",
      { uri: companyPlaybookUri("org_enterprise") },
      { token: "test_admin", modern2026: true }
    );
    expect(crossGet.json.error?.code).toBe(-32602);

    // MCP Apps UI resource intact
    const uiRead = await callMcp("resources/read", { uri: ORDERS_TABLE_URI }, { token: "test_admin" });
    expect(uiRead.json.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
  });

  it("retries transient failures, enforces row caps, summarizes >10 failures, and avoids orphaned queued jobs", async () => {
    const queue = new InMemoryQueue<OrderImportBatchMessage>();
    const ns = new InMemoryUserStateNamespace();
    const env = { ORDER_IMPORTS_QUEUE: queue, USER_STATE: ns };

    // 1. Over 500 rows rejected before queueing
    const tooMany = ["customer_id,product_id,quantity,unit_price"];
    for (let i = 0; i < 501; i++) tooMany.push("cust_acme_northwind,prod_mouse,1,29.99");
    const capRes = await callMcp(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv: tooMany.join("\n") } },
      { token: "test_admin", env }
    );
    expect(capRes.json.result.isError).toBe(true);
    expect(capRes.json.result.content[0].text).toContain("500 rows");

    // 2. 15 bad rows -> sample_failures capped at 10, truncated_failures === 5
    const badLines = ["customer_id,product_id,quantity,unit_price"];
    for (let i = 0; i < 15; i++) badLines.push("cust_acme_northwind,prod_mouse,-1,29.99");
    const startBad = await callMcp(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv: badLines.join("\n") } },
      { token: "test_admin", env }
    );
    const { import_id: badId } = JSON.parse(startBad.json.result.content[0].text);
    const badMsg = makeQueueMessage("m-bad", queue.sent[0]);
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [badMsg] }, env, {} as any);
    const badStatus = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "get_import_status", arguments: { import_id: badId } },
          { token: "test_admin", env }
        )
      ).json.result.content[0].text
    );
    expect(badStatus.sample_failures).toHaveLength(10);
    expect(badStatus.truncated_failures).toBe(5);

    // 3. Transient D1 error triggers message.retry() (NOT ack!)
    const flakyDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => {
            throw new Error("Transient D1 connection reset");
          },
        }),
      }),
    };
    const retryCheckMsg = makeQueueMessage("m-transient", queue.sent[0]);
    await worker.queue(
      { queue: IMPORT_QUEUE_NAME, messages: [retryCheckMsg] },
      { ...env, DB: flakyDb },
      {} as any
    );
    expect(retryCheckMsg.retried).toBe(true);
    expect(retryCheckMsg.acked).toBe(false);

    // 4. Failing queue.sendBatch marks the import 'failed' instead of leaving it orphaned in 'queued'
    const brokenQueue = {
      send: async () => {
        throw new Error("Queue unavailable");
      },
      sendBatch: async () => {
        throw new Error("Queue unavailable");
      },
    };
    const failStart = await callMcp(
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: "customer_id,product_id,quantity,unit_price\ncust_acme_northwind,prod_mouse,1,29.99" },
      },
      { token: "test_admin", env: { ORDER_IMPORTS_QUEUE: brokenQueue, USER_STATE: ns } }
    );
    expect(failStart.json.result.isError).toBe(true);
    const failedImports = [...testImportStore.imports.values()].filter((r) => r.status === "failed" && r.status_reason?.includes("Queue unavailable"));
    expect(failedImports).toHaveLength(1);
  });
});

describe("step-12-queues Better Auth Hardening", () => {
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
