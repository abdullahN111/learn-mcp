import { signAccessToken } from "./auth.js";
import { beforeEach, describe, it, expect } from "vitest";
import worker, {
  companyPlaybookUri,
  IMPORT_QUEUE_NAME,
  InMemoryQueue,
  InMemoryUserStateNamespace,
  InMemoryWorkflowBinding,
  ORDERS_TABLE_URI,
  REPORT_APPROVAL_EVENT_TYPE,
  resetFallbackUserStates,
  resetTestImports,
  resetTestPlaybooks,
  resetTestReports,
  SHARED_SKILL_URI,
  testImportStore,
  testReportStore,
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

describe("Step 13 Durable Jobs with Cloudflare Workflows", () => {
  beforeEach(() => {
    resetTestPlaybooks();
    resetFallbackUserStates();
    resetTestImports();
    resetTestReports();
  });

  it("reads a year of orders in pages, computes summaries, waits for admin approval, and publishes idempotently", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);

    // Seed 105 orders for org_acme in 2026 so Workflow reads 2 pages (100 + 5)
    const seededOrders = [];
    for (let i = 1; i <= 105; i++) {
      const month = i <= 50 ? "01" : i <= 100 ? "02" : "03";
      const day = String(((i - 1) % 28) + 1).padStart(2, "0");
      seededOrders.push({
        order_id: `ord_2026_${String(i).padStart(3, "0")}`,
        order_date: `2026-${month}-${day}T12:00:00.000Z`,
        customer_id: i % 2 === 0 ? "cust_acme_northwind" : "cust_acme_ridgeway",
        customer_name: i % 2 === 0 ? "Northwind Retail" : "Ridgeway Supply",
        product_id: i <= 100 ? "prod_mouse" : "prod_keyboard",
        product_name: i <= 100 ? "Wireless Mouse" : "Mechanical Keyboard",
        quantity: 2,
        unit_price: i <= 100 ? 10 : 50,
        line_total: i <= 100 ? 20 : 100,
      });
    }
    testReportStore.orders.set("org_acme", seededOrders);

    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    // Member (user_bob) starts the sales report
    const startRes = await callMcp(
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2026 } },
      { token: "test_member", env }
    );
    expect(startRes.json.result.isError).toBeFalsy();
    const started = JSON.parse(startRes.json.result.content[0].text);
    expect(started.status).toBe("queued");
    expect(started.orgId).toBe("org_acme");
    expect(started.year).toBe(2026);
    const reportId: string = started.report_id;

    // Wait for Workflow to finish paged reads + summary + save and hibernate on waitForEvent
    await wf.waitUntilWaiting(reportId);

    const waitingRes = await callMcp(
      "tools/call",
      { name: "get_report_status", arguments: { report_id: reportId } },
      { token: "test_member", env }
    );
    const waiting = JSON.parse(waitingRes.json.result.content[0].text);
    expect(waiting.status).toBe("awaiting_approval");
    expect(waiting.workflow_status).toBe("waiting");
    expect(waiting.finished).toBe(false);
    expect(waiting.summary.pages_read).toBe(2);
    expect(waiting.summary.truncated).toBe(false);
    expect(wf.runs.get(reportId)!.sleepCalls).toEqual([
      { name: "pace-after-page-0", duration: "1 second" },
    ]);
    expect(waiting.summary.total_orders).toBe(105);
    expect(waiting.summary.total_revenue).toBe(2500); // 100*20 + 5*100
    expect(waiting.summary.by_month).toHaveLength(3);
    expect(waiting.summary.by_product).toHaveLength(2);
    expect(waiting.summary.by_customer).toHaveLength(2);

    // Non-admin member cannot approve
    const memberApprove = await callMcp(
      "tools/call",
      { name: "approve_report", arguments: { report_id: reportId } },
      { token: "test_member", env }
    );
    expect(memberApprove.json.result.isError).toBe(true);
    expect(memberApprove.json.result.content[0].text).toContain("only a company admin");

    // Admin (user_alice) approves the report
    const adminApprove = await callMcp(
      "tools/call",
      {
        name: "approve_report",
        arguments: { report_id: reportId, decision: "approve", note: "Numbers reconciled" },
      },
      { token: "test_admin", env }
    );
    expect(adminApprove.json.result.isError).toBeFalsy();

    await wf.waitUntilDone(reportId);

    const doneRes = await callMcp(
      "tools/call",
      { name: "get_report_status", arguments: { report_id: reportId } },
      { token: "test_admin", env }
    );
    const done = JSON.parse(doneRes.json.result.content[0].text);
    expect(done.status).toBe("published");
    expect(done.workflow_status).toBe("complete");
    expect(done.finished).toBe(true);
    expect(done.approved_by).toBe("user_alice");
    expect(done.published_at).toBeTruthy();
  });

  it("enforces cross-tenant isolation: another company cannot read status, approve, or tamper with events", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_ceo", orgId: "org_enterprise", role: "admin" },
    ]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    const startRes = await callMcp(
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2026 } },
      { token: "test_admin", env }
    );
    const { report_id: acmeReportId } = JSON.parse(startRes.json.result.content[0].text);
    await wf.waitUntilWaiting(acmeReportId);

    // Enterprise CEO cannot read Acme's report status
    const crossStatus = await callMcp(
      "tools/call",
      { name: "get_report_status", arguments: { report_id: acmeReportId } },
      { token: "test_enterprise", env }
    );
    expect(crossStatus.json.result.isError).toBe(true);
    expect(crossStatus.json.result.content[0].text).toContain("was not found for your company");

    // Enterprise CEO (even with admin role!) cannot approve Acme's report
    const crossApprove = await callMcp(
      "tools/call",
      { name: "approve_report", arguments: { report_id: acmeReportId } },
      { token: "test_enterprise", env }
    );
    expect(crossApprove.json.result.isError).toBe(true);
    expect(crossApprove.json.result.content[0].text).toContain("was not found for your company");

    // Defense-in-depth: even if a tampered cross-tenant event were injected directly into the Workflow,
    // verify-and-publish-report refuses to publish it!
    const handle = await wf.get(acmeReportId);
    await handle.sendEvent({
      type: REPORT_APPROVAL_EVENT_TYPE,
      payload: {
        orgId: "org_enterprise",
        approverUserId: "user_ceo",
        approvedAt: new Date().toISOString(),
        decision: "approve",
      },
    });
    await wf.waitUntilDone(acmeReportId);

    const afterTamper = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "get_report_status", arguments: { report_id: acmeReportId } },
          { token: "test_admin", env }
        )
      ).json.result.content[0].text
    );
    expect(afterTamper.status).toBe("refused");
    expect(afterTamper.published_at).toBeNull();
    expect(afterTamper.refusal_reason).toContain("does not match report company");
  });

  it("re-checks authority at publish time: demoting the approver between approval and publish refuses publication", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { members, db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    const startRes = await callMcp(
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2026 } },
      { token: "test_member", env }
    );
    const { report_id: reportId } = JSON.parse(startRes.json.result.content[0].text);
    await wf.waitUntilWaiting(reportId);

    // Demote user_alice from admin -> member in D1 RIGHT BEFORE the publish step executes
    // (i.e. strictly AFTER approve_report accepted her approval event!).
    wf.onBeforeStep = (stepName) => {
      if (stepName === "verify-and-publish-report") {
        const alice = members.find((m) => m.userId === "user_alice");
        if (alice) alice.role = "member";
      }
    };

    const approveRes = await callMcp(
      "tools/call",
      { name: "approve_report", arguments: { report_id: reportId } },
      { token: "test_admin", env }
    );
    expect(approveRes.json.result.isError).toBeFalsy();

    await wf.waitUntilDone(reportId);

    const status = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "get_report_status", arguments: { report_id: reportId } },
          { token: "test_member", env }
        )
      ).json.result.content[0].text
    );
    expect(status.status).toBe("refused");
    expect(status.finished).toBe(true);
    expect(status.published_at).toBeNull();
    expect(status.refusal_reason).toContain("user_alice");
    expect(status.refusal_reason).toContain("must be 'admin'");
  });

  it("refuses publication when the run starter is removed from the company before publish", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { members, db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    const startRes = await callMcp(
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2026 } },
      { token: "test_member", env }
    );
    const { report_id: reportId } = JSON.parse(startRes.json.result.content[0].text);
    await wf.waitUntilWaiting(reportId);

    // Remove starter user_bob from org_acme before admin approves
    const bobIdx = members.findIndex((m) => m.userId === "user_bob");
    members.splice(bobIdx, 1);

    const approveRes = await callMcp(
      "tools/call",
      { name: "approve_report", arguments: { report_id: reportId } },
      { token: "test_admin", env }
    );
    expect(approveRes.json.result.isError).toBeFalsy();

    await wf.waitUntilDone(reportId);

    const status = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "get_report_status", arguments: { report_id: reportId } },
          { token: "test_admin", env }
        )
      ).json.result.content[0].text
    );
    expect(status.status).toBe("refused");
    expect(status.published_at).toBeNull();
    expect(status.refusal_reason).toContain("user_bob");
    expect(status.refusal_reason).toContain("no longer a member");
  });

  it("retries failed steps without re-running finished steps, handles approval timeout & rejection, and avoids orphaned queued reports", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { db } = makeMutableMemberD1([{ userId: "user_alice", orgId: "org_acme", role: "admin" }]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    // 1. Transient failure in read-orders-page-0 and save-draft-report -> retried automatically & idempotently!
    wf.failOnceSteps.add("read-orders-page-0");
    wf.failOnceSteps.add("save-draft-report");

    const r1 = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "start_sales_report", arguments: { year: 2026 } },
          { token: "test_admin", env }
        )
      ).json.result.content[0].text
    );
    await wf.waitUntilWaiting(r1.report_id);

    const runRec = wf.runs.get(r1.report_id)!;
    expect(runRec.stepAttempts.get("verify-starter-authority")).toBe(1);
    expect(runRec.stepAttempts.get("read-orders-page-0")).toBe(2);
    expect(runRec.stepAttempts.get("save-draft-report")).toBe(2);

    // 2. Trigger waitForEvent timeout -> marks report timed_out cleanly without publishing
    wf.triggerTimeout(r1.report_id);
    await wf.waitUntilDone(r1.report_id);

    const timedOut = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "get_report_status", arguments: { report_id: r1.report_id } },
          { token: "test_admin", env }
        )
      ).json.result.content[0].text
    );
    expect(timedOut.status).toBe("timed_out");
    expect(timedOut.finished).toBe(true);
    expect(timedOut.published_at).toBeNull();
    expect(timedOut.error_message).toContain("timed out");

    // 3. Admin rejection marks report refused with note
    wf.failOnceSteps.clear();
    const r2 = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "start_sales_report", arguments: { year: 2026 } },
          { token: "test_admin", env }
        )
      ).json.result.content[0].text
    );
    await wf.waitUntilWaiting(r2.report_id);
    await callMcp(
      "tools/call",
      {
        name: "approve_report",
        arguments: { report_id: r2.report_id, decision: "reject", note: "Missing Q4 returns" },
      },
      { token: "test_admin", env }
    );
    await wf.waitUntilDone(r2.report_id);

    const rejected = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "get_report_status", arguments: { report_id: r2.report_id } },
          { token: "test_admin", env }
        )
      ).json.result.content[0].text
    );
    expect(rejected.status).toBe("refused");
    expect(rejected.published_at).toBeNull();
    expect(rejected.refusal_reason).toContain("Missing Q4 returns");

    // 4. Failing Workflow.create marks report 'failed' instead of leaving it orphaned in 'queued'
    const brokenWf = {
      create: async () => {
        throw new Error("Workflow binding unavailable");
      },
      get: async () => {
        throw new Error("Workflow binding unavailable");
      },
    };
    const failStart = await callMcp(
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2026 } },
      { token: "test_admin", env: { USER_STATE: ns, SALES_REPORT_WORKFLOW: brokenWf } }
    );
    expect(failStart.json.result.isError).toBe(true);
    const failedReports = [...testReportStore.reports.values()].filter(
      (r) => r.status === "failed" && r.error_message?.includes("Workflow binding unavailable")
    );
    expect(failedReports).toHaveLength(1);
    // 5. Permanently errored Workflow surfaces status='failed' and finished=true in get_report_status
    const erroredWf = {
      create: async (opts?: { id?: string }) => ({
        id: opts?.id ?? "rpt_err",
        status: async () => ({ status: "errored", error: { name: "Error", message: "Neon unreachable after 3 retries" } }),
        sendEvent: async () => {},
      }),
      get: async (id: string) => ({
        id,
        status: async () => ({ status: "errored", error: { name: "Error", message: "Neon unreachable after 3 retries" } }),
        sendEvent: async () => {},
      }),
    };
    const errStart = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "start_sales_report", arguments: { year: 2026 } },
          { token: "test_admin", env: { USER_STATE: ns, SALES_REPORT_WORKFLOW: erroredWf } }
        )
      ).json.result.content[0].text
    );
    const errStatus = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "get_report_status", arguments: { report_id: errStart.report_id } },
          { token: "test_admin", env: { USER_STATE: ns, SALES_REPORT_WORKFLOW: erroredWf } }
        )
      ).json.result.content[0].text
    );
    expect(errStatus.status).toBe("failed");
    expect(errStatus.finished).toBe(true);
    expect(errStatus.error_message).toContain("Neon unreachable");
  });

  it("preserves Step 08-12 tools, isolated Step 13 Queues, Durable Objects, Skills over MCP, and MCP Apps widgets", async () => {
    const toolsRes = await callMcp("tools/list", {}, { token: "test_admin" });
    const names = toolsRes.json.result.tools.map((t: any) => t.name);
    for (const expected of [
      "start_sales_report",
      "get_report_status",
      "approve_report",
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

    // Verify Step 13 isolated Queue still works
    const queue = new InMemoryQueue<OrderImportBatchMessage>();
    const ns = new InMemoryUserStateNamespace();
    const qEnv = { ORDER_IMPORTS_QUEUE: queue, USER_STATE: ns };
    const impStart = await callMcp(
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: "customer_id,product_id,quantity,unit_price\ncust_acme_northwind,prod_mouse,2,29.99" },
      },
      { token: "test_admin", env: qEnv }
    );
    const startedImp = JSON.parse(impStart.json.result.content[0].text);
    expect(startedImp.queue).toBe(IMPORT_QUEUE_NAME);
    expect(IMPORT_QUEUE_NAME).toBe("learn-mcp-step-13-order-imports");

    const msg = makeQueueMessage("m-s13", queue.sent[0]);
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [msg] }, qEnv, {} as any);
    expect(msg.acked).toBe(true);
    expect(testImportStore.orders.size).toBe(1);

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
});

describe("step-13-cloudflare-workflows Better Auth Hardening", () => {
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
