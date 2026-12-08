import { signAccessToken } from "./auth.js";
import { beforeEach, describe, it, expect } from "vitest";
import worker, {
  companyPlaybookUri,
  IMPORT_QUEUE_NAME,
  InMemoryQueue,
  InMemoryUserStateNamespace,
  InMemoryWorkflowBinding,
  LARGE_REPORT_CONFIRM_EVENT_TYPE,
  ORDERS_TABLE_URI,
  RELATED_TASK_META_KEY,
  REPORT_APPROVAL_EVENT_TYPE,
  resetFallbackUserStates,
  resetTestImports,
  resetTestPlaybooks,
  resetTestReports,
  SHARED_SKILL_URI,
  TASK_STATUS_URI,
  TASKS_EXTENSION_ID,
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
    if (typeof params.taskId === "string") {
      headers["Mcp-Name"] = params.taskId;
    }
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

describe("Step 14 Long-Running Work with MCP Tasks", () => {
  beforeEach(() => {
    resetTestPlaybooks();
    resetFallbackUserStates();
    resetTestImports();
    resetTestReports();
  });

  it("advertises MCP Tasks capabilities and runs task-augmented generate_sales_report -> tasks/get -> tasks/list -> tasks/result", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    // 1. Initialize advertises tasks + io.modelcontextprotocol/tasks extension
    const initRes = await callMcp(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
      { token: "test_admin", env }
    );
    expect(initRes.json.result.capabilities.tasks).toBeDefined();
    expect(initRes.json.result.capabilities.tasks.list).toBeDefined();
    expect(initRes.json.result.capabilities.tasks.cancel).toBeDefined();
    expect(initRes.json.result.capabilities.extensions?.[TASKS_EXTENSION_ID]).toBeDefined();

    // 2. tools/list exposes generate_sales_report with taskSupport + TaskStatus widget URI
    const listTools = await callMcp("tools/list", {}, { token: "test_admin", env });
    const genTool = listTools.json.result.tools.find((t: any) => t.name === "generate_sales_report");
    expect(genTool).toBeDefined();
    expect(genTool.execution?.taskSupport).toBe("optional");
    expect(genTool._meta?.ui?.resourceUri).toBe(TASK_STATUS_URI);

    // 3. Task-augmented tools/call returns CreateTaskResult immediately
    const createRes = await callMcp(
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2026, months: 12 },
        task: { ttl: 3_600_000 },
      },
      { token: "test_member", env }
    );
    expect(createRes.json.error).toBeUndefined();
    const taskHandle = createRes.json.result.task;
    expect(taskHandle.taskId).toMatch(/^rpt_2026_/);
    expect(taskHandle.status).toBe("working");
    expect(taskHandle.ttl).toBe(3_600_000);
    expect(createRes.json.result._meta?.[RELATED_TASK_META_KEY]?.taskId).toBe(taskHandle.taskId);

    // 4. Wait until Workflow reaches awaiting_approval, verify tasks/get + tasks/list + premature tasks/result
    await wf.waitUntilWaiting(taskHandle.taskId, REPORT_APPROVAL_EVENT_TYPE);

    const getWaiting = await callMcp(
      "tasks/get",
      { taskId: taskHandle.taskId },
      { token: "test_member", env }
    );
    expect(getWaiting.json.result.status).toBe("working");
    expect(getWaiting.json.result._meta?.reportStatus).toBe("awaiting_approval");
    expect(getWaiting.json.result.progress).toEqual({
      current: 3,
      total: 5,
      step: "wait-for-manager-approval",
    });

    const listed = await callMcp("tasks/list", {}, { token: "test_member", env });
    expect(listed.json.result.cacheScope).toBe("private");
    expect(listed.json.result.tasks.map((t: any) => t.taskId)).toContain(taskHandle.taskId);

    // Also verify tasks/get works on 2026-07-28 modern protocol era (SEP-2663)
    const modernGet = await callMcp(
      "tasks/get",
      { taskId: taskHandle.taskId },
      { token: "test_member", env, modern2026: true }
    );
    expect(modernGet.json.error).toBeUndefined();
    expect(modernGet.json.result.taskId).toBe(taskHandle.taskId);

    const prematureResult = await callMcp(
      "tasks/result",
      { taskId: taskHandle.taskId },
      { token: "test_member", env }
    );
    expect(prematureResult.json.error?.code).toBe(-32602);

    // 5. Admin approves -> Workflow publishes -> tasks/get shows completed -> tasks/result returns report
    const approveRes = await callMcp(
      "tools/call",
      { name: "approve_report", arguments: { report_id: taskHandle.taskId, decision: "approve" } },
      { token: "test_admin", env }
    );
    expect(approveRes.json.result.isError).toBeFalsy();
    await wf.waitUntilDone(taskHandle.taskId);

    const getDone = await callMcp(
      "tasks/get",
      { taskId: taskHandle.taskId },
      { token: "test_admin", env }
    );
    expect(getDone.json.result.status).toBe("completed");
    expect(getDone.json.result.pollInterval).toBeUndefined();
    expect(getDone.json.result.progress).toEqual({
      current: 5,
      total: 5,
      step: "published",
    });

    const resultRes = await callMcp(
      "tasks/result",
      { taskId: taskHandle.taskId },
      { token: "test_admin", env }
    );
    expect(resultRes.json.result.isError).toBeFalsy();
    expect(resultRes.json.result.structuredContent.order_count).toBe(3);
    expect(resultRes.json.result.structuredContent.summary.total_revenue).toBe(1199.82);
    expect(resultRes.json.result._meta?.[RELATED_TASK_META_KEY]?.taskId).toBe(taskHandle.taskId);
  });

  it("pauses >12-month reports in input_required, enforces same-user answer on tasks/update, and resumes to completion", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    const createRes = await callMcp(
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2026, months: 18 },
        task: {},
      },
      { token: "test_member", env }
    );
    const taskId: string = createRes.json.result.task.taskId;

    await wf.waitUntilWaiting(taskId, LARGE_REPORT_CONFIRM_EVENT_TYPE);

    const waitingInput = await callMcp("tasks/get", { taskId }, { token: "test_member", env });
    expect(waitingInput.json.result.status).toBe("input_required");
    expect(waitingInput.json.result.inputRequired.kind).toBe("large_report_confirmation");
    expect(waitingInput.json.result.inputRequired.scope.months).toBe(18);
    expect(waitingInput.json.result.inputRequired.requestedSchema.required).toEqual(["confirm"]);

    // Another user in the SAME company (user_alice) cannot answer user_bob's confirmation prompt!
    const wrongUser = await callMcp(
      "tasks/update",
      { taskId, action: "accept", content: { confirm: true } },
      { token: "test_admin", env }
    );
    expect(wrongUser.json.error?.code).toBe(-32602);
    expect(wrongUser.json.error?.message).toContain("user who started it");

    // Starter (user_bob) confirms via tasks/update -> Workflow scans all 18 months (3 in 2026 + 1 in Feb 2027 = 4 orders)
    const confirmRes = await callMcp(
      "tasks/update",
      { taskId, action: "accept", content: { confirm: true } },
      { token: "test_member", env }
    );
    expect(confirmRes.json.error).toBeUndefined();

    await wf.waitUntilWaiting(taskId, REPORT_APPROVAL_EVENT_TYPE);

    await callMcp(
      "tools/call",
      { name: "approve_report", arguments: { report_id: taskId, decision: "approve" } },
      { token: "test_admin", env }
    );
    await wf.waitUntilDone(taskId);

    const finalResult = await callMcp("tasks/result", { taskId }, { token: "test_member", env });
    expect(finalResult.json.result.structuredContent.order_count).toBe(4);
    expect(finalResult.json.result.structuredContent.months).toBe(18);
  });

  it("cancels an input_required task if the starting user is removed from the company while it waits (both at tasks/update and inside the Workflow)", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { members, db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    // Case A: user_bob is removed from D1 before tasks/update arrives
    const startA = await callMcp(
      "tools/call",
      { name: "generate_sales_report", arguments: { year: 2026, months: 18 }, task: {} },
      { token: "test_member", env }
    );
    const taskIdA: string = startA.json.result.task.taskId;
    await wf.waitUntilWaiting(taskIdA, LARGE_REPORT_CONFIRM_EVENT_TYPE);

    // Remove user_bob from org_acme while task waits in input_required
    const bobIdx = members.findIndex((m) => m.userId === "user_bob");
    members.splice(bobIdx, 1);

    const updateA = await callMcp(
      "tasks/update",
      { taskId: taskIdA, action: "accept", content: { confirm: true } },
      { token: "test_member", env }
    );
    expect(updateA.status).toBe(401);
    expect(wf.runs.get(taskIdA)!.stepAttempts.get("read-orders-page-0")).toBeUndefined();

    // Case B: user_bob is removed right between tasks/update accepting and Workflow step verifying authority
    members.push({ userId: "user_bob", orgId: "org_acme", role: "member" });
    const startB = await callMcp(
      "tools/call",
      { name: "generate_sales_report", arguments: { year: 2026, months: 18 }, task: {} },
      { token: "test_member", env }
    );
    const taskIdB: string = startB.json.result.task.taskId;
    await wf.waitUntilWaiting(taskIdB, LARGE_REPORT_CONFIRM_EVENT_TYPE);

    wf.onBeforeStep = (stepName, id) => {
      if (id === taskIdB && stepName === "verify-confirmation-and-authority") {
        const idx = members.findIndex((m) => m.userId === "user_bob");
        if (idx >= 0) members.splice(idx, 1);
      }
    };

    await callMcp(
      "tasks/update",
      { taskId: taskIdB, action: "accept", content: { confirm: true } },
      { token: "test_member", env }
    );
    await wf.waitUntilDone(taskIdB);

    const statusB = await callMcp("tasks/get", { taskId: taskIdB }, { token: "test_admin", env });
    expect(statusB.json.result.status).toBe("cancelled");
    expect(statusB.json.result.statusMessage).toContain("no longer a member");
    expect(wf.runs.get(taskIdB)!.stepAttempts.get("read-orders-page-0")).toBeUndefined();
  });

  it("refuses another company's task ID on tasks/get, tasks/result, tasks/cancel, tasks/update, and isolates tasks/list", async () => {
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
      { name: "generate_sales_report", arguments: { year: 2026, months: 18 }, task: {} },
      { token: "test_admin", env }
    );
    const acmeTaskId: string = startRes.json.result.task.taskId;
    await wf.waitUntilWaiting(acmeTaskId, LARGE_REPORT_CONFIRM_EVENT_TYPE);

    // Cross-tenant tasks/get -> refused (-32602)
    const crossGet = await callMcp("tasks/get", { taskId: acmeTaskId }, { token: "test_enterprise", env });
    expect(crossGet.json.error?.code).toBe(-32602);
    expect(crossGet.json.error?.message).toContain("was not found for your company");

    // Cross-tenant tasks/result -> refused (-32602)
    const crossResult = await callMcp("tasks/result", { taskId: acmeTaskId }, { token: "test_enterprise", env });
    expect(crossResult.json.error?.code).toBe(-32602);

    // Cross-tenant tasks/cancel -> refused (-32602), Workflow NOT terminated!
    const crossCancel = await callMcp("tasks/cancel", { taskId: acmeTaskId }, { token: "test_enterprise", env });
    expect(crossCancel.json.error?.code).toBe(-32602);
    expect(wf.runs.get(acmeTaskId)!.terminated).toBe(false);

    // Cross-tenant tasks/update -> refused (-32602)
    const crossUpdate = await callMcp(
      "tasks/update",
      { taskId: acmeTaskId, action: "accept", content: { confirm: true } },
      { token: "test_enterprise", env }
    );
    expect(crossUpdate.json.error?.code).toBe(-32602);

    // Cross-tenant tasks/list -> sees zero Acme tasks
    const entList = await callMcp("tasks/list", {}, { token: "test_enterprise", env });
    expect(entList.json.result.tasks).toEqual([]);
  });

  it("cancelling a task via tasks/cancel terminates the underlying Cloudflare Workflow run", async () => {
    const ns = new InMemoryUserStateNamespace();
    const { db } = makeMutableMemberD1([{ userId: "user_alice", orgId: "org_acme", role: "admin" }, { userId: "user_bob", orgId: "org_acme", role: "member" }]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    const startRes = await callMcp(
      "tools/call",
      { name: "generate_sales_report", arguments: { year: 2026, months: 12 }, task: {} },
      { token: "test_admin", env }
    );
    const taskId: string = startRes.json.result.task.taskId;
    await wf.waitUntilWaiting(taskId, REPORT_APPROVAL_EVENT_TYPE);

    // A different non-admin teammate (test_member / user_bob) cannot cancel Alice's task
    const memberCancel = await callMcp("tasks/cancel", { taskId }, { token: "test_member", env });
    expect(memberCancel.json.error?.code).toBe(-32602);
    expect(memberCancel.json.error?.message).toContain("company admin can cancel");
    expect(wf.runs.get(taskId)!.terminated).toBe(false);

    const cancelRes = await callMcp("tasks/cancel", { taskId }, { token: "test_admin", env });
    expect(cancelRes.json.error).toBeUndefined();
    expect(cancelRes.json.result.status).toBe("cancelled");
    expect(wf.runs.get(taskId)!.terminated).toBe(true);
    expect(wf.runs.get(taskId)!.status).toBe("terminated");

    const afterCancel = await callMcp("tasks/get", { taskId }, { token: "test_admin", env });
    expect(afterCancel.json.result.status).toBe("cancelled");

    const cancelledResult = await callMcp("tasks/result", { taskId }, { token: "test_admin", env });
    expect(cancelledResult.json.result.isError).toBe(true);
    expect(cancelledResult.json.result.content[0].text).toContain("Cancelled by user");

    // Declining a >12-month task via tasks/update cancels cleanly without reading any orders
    const largeStart = await callMcp(
      "tools/call",
      { name: "generate_sales_report", arguments: { year: 2026, months: 18 }, task: {} },
      { token: "test_admin", env }
    );
    const largeId: string = largeStart.json.result.task.taskId;
    await wf.waitUntilWaiting(largeId, LARGE_REPORT_CONFIRM_EVENT_TYPE);
    await callMcp(
      "tasks/update",
      { taskId: largeId, action: "decline", content: { confirm: false } },
      { token: "test_admin", env }
    );
    await wf.waitUntilDone(largeId);
    const declinedStatus = await callMcp("tasks/get", { taskId: largeId }, { token: "test_admin", env });
    expect(declinedStatus.json.result.status).toBe("cancelled");
    expect(wf.runs.get(largeId)!.stepAttempts.get("read-orders-page-0")).toBeUndefined();
  });

  it("serves the TaskStatus MCP Apps widget and preserves Step 08-13 fallback tools, approver demotion guard, Queues, DOs, and Skills", async () => {
    // 1. TaskStatus widget resource is bundled & served with MCP Apps MIME type
    const widgetRes = await callMcp("resources/read", { uri: TASK_STATUS_URI }, { token: "test_admin" });
    expect(widgetRes.json.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect(widgetRes.json.result.contents[0].text).toContain("Sales Report Task");

    // 2. All 20 tools (Step 14 + Step 08-13) are registered
    const toolsRes = await callMcp("tools/list", {}, { token: "test_admin" });
    const names = toolsRes.json.result.tools.map((t: any) => t.name);
    for (const expected of [
      "generate_sales_report",
      "start_sales_report",
      "get_report_status",
      "confirm_sales_report",
      "cancel_sales_report",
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

    // 3. Fallback non-task generate_sales_report + approver demotion guard (Step 13) still works
    const ns = new InMemoryUserStateNamespace();
    const { members, db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env: Record<string, any> = { USER_STATE: ns, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    const fallbackStart = await callMcp(
      "tools/call",
      { name: "generate_sales_report", arguments: { year: 2026 } },
      { token: "test_member", env }
    );
    expect(fallbackStart.json.result._meta?.ui?.resourceUri).toBe(TASK_STATUS_URI);
    const { report_id: rptId } = JSON.parse(fallbackStart.json.result.content[0].text);
    await wf.waitUntilWaiting(rptId, REPORT_APPROVAL_EVENT_TYPE);

    wf.onBeforeStep = (stepName) => {
      if (stepName === "verify-and-publish-report") {
        const alice = members.find((m) => m.userId === "user_alice");
        if (alice) alice.role = "member";
      }
    };
    await callMcp(
      "tools/call",
      { name: "approve_report", arguments: { report_id: rptId } },
      { token: "test_admin", env }
    );
    await wf.waitUntilDone(rptId);

    const refused = JSON.parse(
      (
        await callMcp(
          "tools/call",
          { name: "get_report_status", arguments: { report_id: rptId } },
          { token: "test_member", env }
        )
      ).json.result.content[0].text
    );
    expect(refused.status).toBe("refused");
    expect(refused.published_at).toBeNull();

    // 4. Isolated Step 14 Queue + Skills + OrdersTable widget intact
    const queue = new InMemoryQueue<OrderImportBatchMessage>();
    const qEnv = { ORDER_IMPORTS_QUEUE: queue, USER_STATE: ns };
    const imp = await callMcp(
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: "customer_id,product_id,quantity,unit_price\ncust_acme_northwind,prod_mouse,2,29.99" },
      },
      { token: "test_admin", env: qEnv }
    );
    expect(JSON.parse(imp.json.result.content[0].text).queue).toBe("learn-mcp-step-14-order-imports");
    const msg = makeQueueMessage("m-s14", queue.sent[0]);
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [msg] }, qEnv, {} as any);
    expect(msg.acked).toBe(true);
    expect(testImportStore.orders.size).toBe(1);

    const acmeSkills = await callMcp("skills/list", {}, { token: "test_member", modern2026: true });
    expect(acmeSkills.json.result.cacheScope).toBe("private");
    expect(acmeSkills.json.result.skills.map((s: any) => s.uri)).toContain(SHARED_SKILL_URI);

    const crossSkill = await callMcp(
      "skills/get",
      { uri: companyPlaybookUri("org_enterprise") },
      { token: "test_admin", modern2026: true }
    );
    expect(crossSkill.json.error?.code).toBe(-32602);

    const ordersUi = await callMcp("resources/read", { uri: ORDERS_TABLE_URI }, { token: "test_admin" });
    expect(ordersUi.json.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
  });
});

describe("step-14-tasks Better Auth Hardening", () => {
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
