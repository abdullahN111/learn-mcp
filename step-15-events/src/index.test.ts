import { signAccessToken } from "./auth.js";
import { beforeEach, describe, it, expect } from "vitest";
import worker, {
  companyPlaybookUri,
  deliverEventToWebhook,
  EVENTS_DLQ_NAME,
  EVENTS_EXTENSION_ID,
  EVENTS_QUEUE_NAME,
  handleDomainEventsQueue,
  IMPORT_QUEUE_NAME,
  InMemoryEventsQueue,
  InMemoryQueue,
  InMemoryUserStateNamespace,
  InMemoryWorkflowBinding,
  ORDERS_TABLE_URI,
  REPORT_APPROVAL_EVENT_TYPE,
  resetFallbackUserStates,
  resetTestEvents,
  resetTestImports,
  resetTestPlaybooks,
  resetTestReports,
  SALES_CHART_URI,
  SHARED_SKILL_URI,
  TASK_STATUS_URI,
  TASKS_EXTENSION_ID,
  testEventOutboxStore,
  testImportStore,
  validateWebhookUrl,
} from "./index.js";
import type { OrderImportBatchMessage, QueueMessageLike } from "./imports.js";
import type { DomainEventQueueMessage } from "./events.js";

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

function makeQueueMessage<T>(
  id: string,
  body: T
): QueueMessageLike<T> & { acked: boolean; retried: boolean } {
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

describe("Step 15 MCP Events Extension, Transactional Outbox & SSRF-Safe Delivery", () => {
  beforeEach(() => {
    resetTestPlaybooks();
    resetFallbackUserStates();
    resetTestImports();
    resetTestReports();
    resetTestEvents();
  });

  it("advertises Events capability, emits order.created and sales.threshold_reached via transactional outbox, and never emits on rolled-back orders", async () => {
    const ns = new InMemoryUserStateNamespace();
    const eventsQueue = new InMemoryEventsQueue();
    const { db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env = { USER_STATE: ns, DOMAIN_EVENTS_QUEUE: eventsQueue, DB: db };

    // 1. Initialize advertises io.modelcontextprotocol/events with poll, push, webhook
    const initRes = await callMcp(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "events-test", version: "1.0.0" },
      },
      { token: "test_admin", env }
    );
    const eventsCap = initRes.json.result.capabilities.extensions?.[EVENTS_EXTENSION_ID];
    expect(eventsCap).toBeDefined();
    expect(eventsCap.delivery).toEqual(["poll", "push", "webhook"]);
    expect(eventsCap.eventTypes).toEqual(["order.created", "sales.threshold_reached"]);

    // 2. Non-admin cannot change monthly threshold
    const memberThreshold = await callMcp(
      "events/subscribe",
      { eventTypes: ["order.created"], deliveryMode: "poll", monthlyThreshold: 500 },
      { token: "test_member", env }
    );
    expect(memberThreshold.json.error?.code).toBe(-32602);

    // 3. Admin subscribes and sets company threshold to $500
    const subRes = await callMcp(
      "events/subscribe",
      {
        eventTypes: ["order.created", "sales.threshold_reached"],
        deliveryMode: "poll",
        monthlyThreshold: 500,
      },
      { token: "test_admin", env }
    );
    expect(subRes.json.error).toBeUndefined();
    expect(subRes.json.result.monthly_threshold).toBe(500);
    expect(subRes.json.result.cacheScope).toBe("private");

    // 4. Rolled-back order (invalid customer) emits ZERO events to outbox and ZERO queue messages
    const badOrder = await callMcp(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customer_id: "invalid_cust",
          items: [{ product_id: "prod_mouse", quantity: 10, unit_price: 100 }],
        },
      },
      { token: "test_admin", env }
    );
    expect(badOrder.json.result.isError).toBe(true);
    expect(testEventOutboxStore.outbox.size).toBe(0);
    expect(eventsQueue.sent).toHaveLength(0);

    // 5. Order #1 ($300 < $500) emits ONLY order.created (no PII fields)
    const ord1 = await callMcp(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customer_id: "cust_acme_northwind",
          items: [{ product_id: "prod_mouse", quantity: 10, unit_price: 30 }],
        },
      },
      { token: "test_admin", env }
    );
    expect(ord1.json.result.isError).toBeFalsy();
    const ord1Data = JSON.parse(ord1.json.result.content[0].text);
    expect(ord1Data.events_emitted.map((e: any) => e.event_type)).toEqual(["order.created"]);
    expect(eventsQueue.sent).toHaveLength(1);
    expect(eventsQueue.sent[0].payload.order_id).toBe(ord1Data.order_id);
    expect(eventsQueue.sent[0].payload.total_amount).toBe(300);
    expect(eventsQueue.sent[0].payload.email).toBeUndefined();

    // 6. Order #2 ($250 -> $550 >= $500) crosses threshold -> emits BOTH order.created AND sales.threshold_reached!
    const ord2 = await callMcp(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customer_id: "cust_acme_ridgeway",
          items: [{ product_id: "prod_keyboard", quantity: 5, unit_price: 50 }],
        },
      },
      { token: "test_admin", env }
    );
    const ord2Data = JSON.parse(ord2.json.result.content[0].text);
    expect(ord2Data.events_emitted.map((e: any) => e.event_type)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    expect(eventsQueue.sent).toHaveLength(3);
    const thresholdMsg = eventsQueue.sent.find((m) => m.event_type === "sales.threshold_reached")!;
    expect(thresholdMsg.payload.monthly_total).toBe(550);
    expect(thresholdMsg.payload.threshold).toBe(500);
    expect(thresholdMsg.payload.previous_total).toBe(300);

    // 7. Order #3 ($100 -> $650) does NOT re-emit sales.threshold_reached for the same (org, month, threshold)
    const ord3 = await callMcp(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customer_id: "cust_acme_northwind",
          items: [{ product_id: "prod_mouse", quantity: 2, unit_price: 50 }],
        },
      },
      { token: "test_admin", env }
    );
    const ord3Data = JSON.parse(ord3.json.result.content[0].text);
    expect(ord3Data.events_emitted.map((e: any) => e.event_type)).toEqual(["order.created"]);

    // Consume all 4 queued messages through worker.queue
    const batchMsgs = eventsQueue.sent.map((m, idx) => makeQueueMessage(`ev-${idx}`, m));
    await worker.queue({ queue: EVENTS_QUEUE_NAME, messages: batchMsgs }, env, {} as any);
    expect(batchMsgs.every((m) => m.acked)).toBe(true);

    const listed = await callMcp("events/list", {}, { token: "test_admin", env });
    expect(listed.json.result.events).toHaveLength(4);
    expect(listed.json.result.cacheScope).toBe("private");

    // Verify events/list works under 2026-07-28 modern protocol era too
    const modernEvents = await callMcp("events/list", {}, { token: "test_admin", env, modern2026: true });
    expect(modernEvents.json.error).toBeUndefined();
    expect(modernEvents.json.result.events).toHaveLength(4);
    expect(modernEvents.json.result.cacheScope).toBe("private");
  });

  it("deduplicates duplicate queue deliveries, enforces strict SSRF webhook validation (no private IPs, no redirects), and skips removed members", async () => {
    const ns = new InMemoryUserStateNamespace();
    const eventsQueue = new InMemoryEventsQueue();
    const { members, db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_bob", orgId: "org_acme", role: "member" },
    ]);
    const env = { USER_STATE: ns, DOMAIN_EVENTS_QUEUE: eventsQueue, DB: db };

    // 1. SSRF validation blocks http://, localhost, private IPv4, IMDS, IPv6 loopback, octal IP, credentials
    const blockedUrls = [
      "http://hooks.example.com/events",
      "https://localhost/hook",
      "https://localhost./hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/internal",
      "https://172.16.5.10/internal",
      "https://192.168.1.5/internal",
      "https://[::1]/hook",
      "https://0177.0.0.1/hook",
      "https://2130706433/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://metadata.google.internal./computeMetadata/v1/",
      "https://user:secret@hooks.example.com/events",
    ];
    for (const bad of blockedUrls) {
      expect(validateWebhookUrl(bad).ok).toBe(false);
    }
    expect(validateWebhookUrl("https://hooks.example.com/stockroom").ok).toBe(true);

    // Subscription API rejects private URL
    const badSub = await callMcp(
      "events/subscribe",
      {
        eventTypes: ["order.created"],
        deliveryMode: "webhook",
        webhookUrl: "https://169.254.169.254/latest/meta-data",
      },
      { token: "test_admin", env }
    );
    expect(badSub.json.error?.code).toBe(-32602);
    expect(badSub.json.error?.message).toContain("private, loopback, or link-local");

    // 2. Valid HTTPS webhooks for Alice and Bob
    await callMcp(
      "events/subscribe",
      {
        eventTypes: ["order.created"],
        deliveryMode: "webhook",
        webhookUrl: "https://hooks.example.com/alice",
      },
      { token: "test_admin", env }
    );
    await callMcp(
      "events/subscribe",
      {
        eventTypes: ["order.created"],
        deliveryMode: "webhook",
        webhookUrl: "https://hooks.example.com/bob",
      },
      { token: "test_member", env }
    );

    // Remove Bob from D1 before the event is delivered -> Bob's webhook MUST NOT be called!
    const bobIdx = members.findIndex((m) => m.userId === "user_bob");
    members.splice(bobIdx, 1);

    await callMcp(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customer_id: "cust_acme_northwind",
          items: [{ product_id: "prod_mouse", quantity: 1, unit_price: 29.99 }],
        },
      },
      { token: "test_admin", env }
    );
    expect(eventsQueue.sent).toHaveLength(1);

    const deliveredUrls: string[] = [];
    const seenRedirectModes: Array<RequestRedirect | undefined> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      deliveredUrls.push(String(input));
      seenRedirectModes.push(init?.redirect);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // First delivery -> Alice's webhook called ONCE with redirect="manual"; Bob skipped (removed)
    const msg1 = makeQueueMessage<DomainEventQueueMessage>("m1", eventsQueue.sent[0]);
    await handleDomainEventsQueue({ queue: EVENTS_QUEUE_NAME, messages: [msg1] }, env, {
      fetchFn: mockFetch,
    });
    expect(msg1.acked).toBe(true);
    expect(deliveredUrls).toEqual(["https://hooks.example.com/alice"]);
    expect(seenRedirectModes).toEqual(["manual"]);

    // Second (DUPLICATE!) delivery of the exact same event_id -> deduplicated! Webhook NOT called again!
    const msgDup = makeQueueMessage<DomainEventQueueMessage>("m1-dup", eventsQueue.sent[0]);
    await handleDomainEventsQueue({ queue: EVENTS_QUEUE_NAME, messages: [msgDup] }, env, {
      fetchFn: mockFetch,
    });
    expect(msgDup.acked).toBe(true);
    expect(deliveredUrls).toHaveLength(1);

    // 3. Webhook returning HTTP 302 redirect is explicitly rejected (redirect: "manual")
    const redirectFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/admin" } });
    const redirectRes = await deliverEventToWebhook(
      "https://hooks.example.com/redir",
      {
        event_id: "evt_test_redir",
        event_type: "order.created",
        org_id: "org_acme",
        user_id: "user_alice",
        request_id: "req-1",
        occurred_at: new Date().toISOString(),
        payload: {},
      },
      redirectFetch
    );
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.error).toContain("redirect");
  });

  it("enforces strict cross-tenant isolation across events/list, list_recent_events, unsubscribe, react_to_sales_event, and tampered queue envelopes", async () => {
    const ns = new InMemoryUserStateNamespace();
    const eventsQueue = new InMemoryEventsQueue();
    const { db } = makeMutableMemberD1([
      { userId: "user_alice", orgId: "org_acme", role: "admin" },
      { userId: "user_ceo", orgId: "org_enterprise", role: "admin" },
    ]);
    const env = { USER_STATE: ns, DOMAIN_EVENTS_QUEUE: eventsQueue, DB: db };

    // Acme subscribes and creates an order
    const acmeSub = await callMcp(
      "events/subscribe",
      { eventTypes: ["order.created"], deliveryMode: "poll" },
      { token: "test_admin", env }
    );
    const acmeSubId: string = acmeSub.json.result.subscription.subscription_id;

    const ordRes = await callMcp(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customer_id: "cust_acme_northwind",
          items: [{ product_id: "prod_mouse", quantity: 2, unit_price: 29.99 }],
        },
      },
      { token: "test_admin", env }
    );
    const acmeEventId: string = JSON.parse(ordRes.json.result.content[0].text).events_emitted[0].event_id;

    // Deliver Acme's event
    await worker.queue(
      { queue: EVENTS_QUEUE_NAME, messages: [makeQueueMessage("m-acme", eventsQueue.sent[0])] },
      env,
      {} as any
    );

    // Tampered queue message trying to inject Acme's event_id under org_enterprise -> ignored!
    const tamperedMsg = makeQueueMessage<DomainEventQueueMessage>("m-tamper", {
      ...eventsQueue.sent[0],
      tenant: { orgId: "org_enterprise", userId: "user_ceo", requestId: "req-tamper" },
    });
    await worker.queue({ queue: EVENTS_QUEUE_NAME, messages: [tamperedMsg] }, env, {} as any);
    expect(tamperedMsg.acked).toBe(true);

    // Enterprise sees ZERO events on events/list and list_recent_events
    const entEvents = await callMcp("events/list", {}, { token: "test_enterprise", env });
    expect(entEvents.json.result.events).toEqual([]);
    expect(entEvents.json.result.active_subscriptions).toBe(0);

    const entFallback = await callMcp(
      "tools/call",
      { name: "list_recent_events", arguments: {} },
      { token: "test_enterprise", env }
    );
    const entFallbackData = JSON.parse(entFallback.json.result.content[0].text);
    expect(entFallbackData.events).toEqual([]);
    expect(entFallbackData.active_subscriptions).toEqual([]);

    // Enterprise cannot unsubscribe Acme's subscription
    const crossUnsub = await callMcp(
      "events/unsubscribe",
      { subscriptionId: acmeSubId },
      { token: "test_enterprise", env }
    );
    expect(crossUnsub.json.result.removed).toBe(false);

    // Enterprise cannot react to Acme's event_id
    const crossReact = await callMcp(
      "tools/call",
      { name: "react_to_sales_event", arguments: { event_id: acmeEventId } },
      { token: "test_enterprise", env }
    );
    expect(crossReact.json.result.isError).toBe(true);
    expect(crossReact.json.result.content[0].text).toContain("was not found for your company");
  });

  it("connects events to MCP Tasks and MCP Apps widgets via react_to_sales_event", async () => {
    const ns = new InMemoryUserStateNamespace();
    const eventsQueue = new InMemoryEventsQueue();
    const { db } = makeMutableMemberD1([{ userId: "user_alice", orgId: "org_acme", role: "admin" }]);
    const env: Record<string, any> = { USER_STATE: ns, DOMAIN_EVENTS_QUEUE: eventsQueue, DB: db };
    const wf = new InMemoryWorkflowBinding(() => env);
    env.SALES_REPORT_WORKFLOW = wf;

    // Lower threshold to $100 and create an order for $250 -> emits both events
    await callMcp(
      "tools/call",
      {
        name: "configure_event_subscription",
        arguments: { action: "set_threshold", monthly_threshold: 100 },
      },
      { token: "test_admin", env }
    );

    const ord = JSON.parse(
      (
        await callMcp(
          "tools/call",
          {
            name: "create_order",
            arguments: {
              customer_id: "cust_acme_northwind",
              items: [{ product_id: "prod_keyboard", quantity: 5, unit_price: 50 }],
            },
          },
          { token: "test_admin", env }
        )
      ).json.result.content[0].text
    );
    const orderEventId = ord.events_emitted.find((e: any) => e.event_type === "order.created").event_id;
    const thresholdEventId = ord.events_emitted.find(
      (e: any) => e.event_type === "sales.threshold_reached"
    ).event_id;

    // 1. Reacting to sales.threshold_reached starts a durable generate_sales_report MCP Task & opens TaskStatus widget!
    const reactThreshold = await callMcp(
      "tools/call",
      { name: "react_to_sales_event", arguments: { event_id: thresholdEventId } },
      { token: "test_admin", env }
    );
    expect(reactThreshold.json.result.isError).toBeFalsy();
    expect(reactThreshold.json.result._meta?.ui?.resourceUri).toBe(TASK_STATUS_URI);
    const taskData = JSON.parse(reactThreshold.json.result.content[0].text);
    expect(taskData.reaction).toBe("started_sales_report_task");
    expect(taskData.taskId).toMatch(/^rpt_/);

    await wf.waitUntilWaiting(taskData.taskId, REPORT_APPROVAL_EVENT_TYPE);
    const taskCheck = await callMcp("tasks/get", { taskId: taskData.taskId }, { token: "test_admin", env });
    expect(taskCheck.json.result._meta?.reportStatus).toBe("awaiting_approval");

    // 2. Reacting to order.created opens the SalesChart MCP Apps widget with live series
    const reactOrder = await callMcp(
      "tools/call",
      { name: "react_to_sales_event", arguments: { event_id: orderEventId } },
      { token: "test_admin", env }
    );
    expect(reactOrder.json.result.isError).toBeFalsy();
    expect(reactOrder.json.result._meta?.ui?.resourceUri).toBe(SALES_CHART_URI);
    expect(reactOrder.json.result.structuredContent.reaction).toBe("opened_sales_chart_widget");
  });

  it("keeps outbox events durable if queue publish fails after commit, handles DLQ, and preserves all Step 08-14 capabilities", async () => {
    const ns = new InMemoryUserStateNamespace();
    const brokenQueue = {
      send: async () => {
        throw new Error("Queue temporarily down");
      },
      sendBatch: async () => {
        throw new Error("Queue temporarily down");
      },
    };
    const env = { USER_STATE: ns, DOMAIN_EVENTS_QUEUE: brokenQueue };

    // 1. Order STILL succeeds even if post-commit queue publish fails; outbox keeps event in 'pending'
    const ord = await callMcp(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customer_id: "cust_acme_northwind",
          items: [{ product_id: "prod_mouse", quantity: 1, unit_price: 29.99 }],
        },
      },
      { token: "test_admin", env }
    );
    expect(ord.json.result.isError).toBeFalsy();
    const eventId = JSON.parse(ord.json.result.content[0].text).events_emitted[0].event_id;
    expect(testEventOutboxStore.outbox.get(`org_acme:${eventId}`)?.status).toBe("pending");

    // list_recent_events fallback STILL surfaces the committed event!
    const fallbackList = await callMcp(
      "tools/call",
      { name: "list_recent_events", arguments: {} },
      { token: "test_admin", env }
    );
    const listData = JSON.parse(fallbackList.json.result.content[0].text);
    expect(listData.events.map((e: any) => e.event_id)).toContain(eventId);

    // 2. DLQ marks exhausted event failed
    const dlqMsg = makeQueueMessage<DomainEventQueueMessage>("dlq-1", {
      event_id: eventId,
      event_type: "order.created",
      tenant: { orgId: "org_acme", userId: "user_alice", requestId: "r-1" },
      occurred_at: new Date().toISOString(),
      payload: {},
    });
    await worker.queue({ queue: EVENTS_DLQ_NAME, messages: [dlqMsg] }, env, {} as any);
    expect(dlqMsg.acked).toBe(true);
    expect(testEventOutboxStore.outbox.get(`org_acme:${eventId}`)?.status).toBe("failed");

    // 3. All 23 tools (Step 08-15) registered, plus Tasks, isolated Step 15 Import Queue, Skills & Widgets
    const toolsRes = await callMcp("tools/list", {}, { token: "test_admin" });
    const names = toolsRes.json.result.tools.map((t: any) => t.name);
    expect(names).toHaveLength(23);
    for (const expected of [
      "list_recent_events",
      "configure_event_subscription",
      "react_to_sales_event",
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

    const init = await callMcp("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "reg", version: "1.0.0" },
    });
    expect(init.json.result.capabilities.extensions?.[TASKS_EXTENSION_ID]).toBeDefined();
    expect(init.json.result.capabilities.extensions?.[EVENTS_EXTENSION_ID]).toBeDefined();

    const importQueue = new InMemoryQueue<OrderImportBatchMessage>();
    const imp = await callMcp(
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: "customer_id,product_id,quantity,unit_price\ncust_acme_northwind,prod_mouse,1,29.99" },
      },
      { token: "test_admin", env: { ORDER_IMPORTS_QUEUE: importQueue, USER_STATE: ns } }
    );
    expect(JSON.parse(imp.json.result.content[0].text).queue).toBe("learn-mcp-step-15-order-imports");
    const impMsg = makeQueueMessage("imp-15", importQueue.sent[0]);
    await worker.queue({ queue: IMPORT_QUEUE_NAME, messages: [impMsg] }, { USER_STATE: ns }, {} as any);
    expect(impMsg.acked).toBe(true);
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

describe("step-15-events Better Auth Hardening", () => {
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
