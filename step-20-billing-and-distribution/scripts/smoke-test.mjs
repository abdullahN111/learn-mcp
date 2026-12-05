#!/usr/bin/env node
/**
 * 16-Point Live Smoke, Billing Security & Cross-Client Verification (Step 20)
 */

const rawBase =
  process.argv[2] ||
  process.env.SMOKE_BASE_URL ||
  "https://learn-mcp-step-20.abddev.workers.dev";
const BASE_ORIGIN = rawBase.replace(/\/mcp\/?$/, "").replace(/\/+$/, "");
const MCP_URL = `${BASE_ORIGIN}/mcp`;

async function rpc(method, params, token, headers = {}) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "MCP-Protocol-Version": headers["MCP-Protocol-Version"] || "2025-11-25",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
  let json = null;
  try {
    json = JSON.parse(dataLine ? dataLine.slice(6) : text);
  } catch {}
  return {
    status: res.status,
    wwwAuth: res.headers.get("www-authenticate"),
    cacheControl: res.headers.get("cache-control"),
    json,
  };
}

async function main() {
  console.log(`Running 16-point Step 20 live billing & cross-client verification against ${BASE_ORIGIN} ...`);

  const healthRes = await fetch(`${BASE_ORIGIN}/health`);
  const healthJson = await healthRes.json();
  const readyRes = await fetch(`${BASE_ORIGIN}/ready`);
  const readyText = await readyRes.text();
  const readyJson = JSON.parse(readyText);

  const badWebhook = await fetch(`${BASE_ORIGIN}/webhooks/stripe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1700000000,v1=invalid" },
    body: JSON.stringify({ id: "evt_smoke_bad", type: "checkout.session.completed", created: 1, data: { object: {} } }),
  });

  const unauth = await rpc("tools/list", {}, null);
  const evilOrigin = await rpc("tools/list", {}, "test_admin", { Origin: "https://evil.example.com" });
  const claudeOrigin = await rpc("tools/list", {}, "test_admin", { Origin: "https://claude.ai" });
  const geminiOrigin = await rpc("tools/list", {}, "test_admin", { Origin: "https://gemini.google.com" });

  const tools = claudeOrigin.json?.result?.tools || [];
  const hasForbiddenInput = tools.some((t) =>
    Object.keys(t.inputSchema?.properties || {}).some((k) =>
      ["orgId", "org_id", "userId", "user_id", "tenantId", "tenant_id"].includes(k)
    )
  );

  const safeParse = (s) => {
    try {
      return JSON.parse(s || "{}");
    } catch {
      return { raw: s };
    }
  };

  // Live billing tools: get_my_plan (Acme vs Enterprise) + non-admin upgrade refusal + admin Stripe test Checkout creation!
  const acmePlan = await rpc("tools/call", { name: "get_my_plan", arguments: {} }, "test_admin");
  const acmePlanData = safeParse(acmePlan.json?.result?.content?.[0]?.text);

  const entPlan = await rpc("tools/call", { name: "get_my_plan", arguments: {} }, "test_enterprise");
  const entPlanData = safeParse(entPlan.json?.result?.content?.[0]?.text);

  const memberUpgrade = await rpc("tools/call", { name: "upgrade_plan", arguments: { target_plan: "team" } }, "test_member");

  const adminUpgrade = await rpc("tools/call", { name: "upgrade_plan", arguments: { target_plan: "team" } }, "test_admin");
  const adminUpgradeData = safeParse(adminUpgrade.json?.result?.content?.[0]?.text);

  const acmeDash = await rpc(
    "tools/call",
    { name: "compose_sales_dashboard", arguments: { intent: "executive_overview" } },
    "test_admin"
  );
  const acmeDashData = safeParse(acmeDash.json?.result?.content?.[0]?.text);

  const widgetUris = [
    "ui://stockroom/orders-table.html",
    "ui://stockroom/sales-chart.html",
    "ui://stockroom/order-form.html",
    "ui://stockroom/task-status.html",
    "ui://stockroom/sales-dashboard.html",
    "ui://stockroom/plan-usage.html",
  ];
  const widgetChecks = await Promise.all(
    widgetUris.map((uri) => rpc("resources/read", { uri }, "test_admin"))
  );
  const allWidgetsSafe = widgetChecks.every((w) => {
    const item = w.json?.result?.contents?.[0];
    return (
      w.status === 200 &&
      item?.mimeType === "text/html;profile=mcp-app" &&
      typeof item?.text === "string" &&
      item.text.length > 1000 &&
      !item.text.includes("window.openai") &&
      !item.text.includes("https://cdn.")
    );
  });

  const checks = [
    ["1. GET /health (learn-mcp-step-20)", healthRes.status === 200 && healthJson?.server === "learn-mcp-step-20"],
    ["2. GET /ready all bindings + Stripe test mode ready (secret-free)", readyRes.status === 200 && readyJson?.status === "ready" && readyJson?.checks?.stripe_test_mode_configured === true && !readyText.includes("sk_test_") && !readyText.includes("rk_test_") && !readyText.includes("whsec_")],
    ["3. POST /webhooks/stripe rejects invalid signature (400)", badWebhook.status === 400],
    ["4. Unauthenticated /mcp -> 401", unauth.status === 401],
    ["5. Origin guard (evil=403; Claude/Gemini=200)", evilOrigin.status === 403 && claudeOrigin.status === 200 && geminiOrigin.status === 200],
    ["6. 30 tools registered with 0 caller tenant-ID fields", tools.length === 30 && !hasForbiddenInput],
    ["7. Live get_my_plan (org_acme) returns plan + DO usage + PlanUsage widget", acmePlan.status === 200 && acmePlanData.orgId === "org_acme" && acmePlan.json?.result?._meta?.ui?.resourceUri === "ui://stockroom/plan-usage.html"],
    ["8. Live get_my_plan cross-tenant isolation (org_enterprise = team)", entPlan.status === 200 && entPlanData.orgId === "org_enterprise" && entPlanData.plan?.plan_id === "team"],
    ["9. Non-admin member calling upgrade_plan -> 403", memberUpgrade.status === 403],
    ["10. Admin upgrade_plan creates REAL Stripe test Checkout session (cs_test_...)", adminUpgrade.status === 200 && !adminUpgrade.json?.result?.isError && String(adminUpgradeData.session_id).startsWith("cs_test_") && String(adminUpgradeData.checkout_url).startsWith("https://checkout.stripe.com/")],
    ["11. Live compose_sales_dashboard works under DO monthly metering", acmeDash.status === 200 && acmeDashData.orgId === "org_acme"],
    ["12. Private Cache-Control on /mcp responses", String(acmePlan.cacheControl).includes("private")],
    ["13. GET /billing/success returns friendly post-checkout page", (await fetch(`${BASE_ORIGIN}/billing/success`)).status === 200],
    ["14. GET /billing/cancel returns friendly cancel page", (await fetch(`${BASE_ORIGIN}/billing/cancel`)).status === 200],
    ["15. OAuth metadata includes sales:admin scope", (await (await fetch(`${BASE_ORIGIN}/.well-known/oauth-protected-resource`)).json()).scopes_supported?.includes("sales:admin")],
    ["16. All 6 portable MCP Apps widgets safe (including PlanUsage)", allWidgetsSafe],
  ];

  for (const [label, ok] of checks) {
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}`);
  }
  const passed = checks.filter(([, ok]) => ok).length;
  console.log(`\nStep 20 Live Verification (${BASE_ORIGIN}): ${passed}/${checks.length} passed.`);
  if (passed !== checks.length) process.exit(1);
}

main().catch((err) => {
  console.error("Smoke test failed:", err.message);
  process.exit(1);
});
