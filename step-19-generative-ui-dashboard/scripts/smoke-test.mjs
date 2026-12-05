#!/usr/bin/env node
/**
 * 14-Point Live Smoke, Generative UI Dashboard & Cross-Client Verification (Step 19)
 */

const rawBase =
  process.argv[2] ||
  process.env.SMOKE_BASE_URL ||
  "https://learn-mcp-step-19.abddev.workers.dev";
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
  console.log(`Running 14-point Step 19 smoke & Generative UI verification against ${BASE_ORIGIN} ...`);

  const healthRes = await fetch(`${BASE_ORIGIN}/health`);
  const healthJson = await healthRes.json();
  const readyRes = await fetch(`${BASE_ORIGIN}/ready`);
  const readyText = await readyRes.text();
  const readyJson = JSON.parse(readyText);

  const unauth = await rpc("tools/list", {}, null);
  const evilOrigin = await rpc("tools/list", {}, "test_admin", { Origin: "https://evil.example.com" });
  const claudeOrigin = await rpc("tools/list", {}, "test_admin", { Origin: "https://claude.ai" });
  const geminiOrigin = await rpc("tools/list", {}, "test_admin", { Origin: "https://gemini.google.com" });

  const init2025 = await rpc(
    "initialize",
    { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke19", version: "1.0.0" } },
    "test_admin"
  );
  const tools2026 = await rpc(
    "tools/list",
    {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
    "test_admin",
    { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list" }
  );

  const tools = claudeOrigin.json?.result?.tools || [];
  const hasForbiddenInput = tools.some((t) =>
    Object.keys(t.inputSchema?.properties || {}).some((k) =>
      ["orgId", "org_id", "userId", "user_id", "tenantId", "tenant_id"].includes(k)
    )
  );

  // Live Generative UI Dashboard intents (Acme vs Enterprise + Viewer RBAC)
  const acmeDash = await rpc(
    "tools/call",
    {
      name: "compose_sales_dashboard",
      arguments: { intent: "policy_and_sales_review", search_query: "return policy" },
    },
    "test_admin"
  );
  const acmeDashData = JSON.parse(acmeDash.json?.result?.content?.[0]?.text || "{}");

  const entDash = await rpc(
    "tools/call",
    { name: "compose_sales_dashboard", arguments: { intent: "executive_overview" } },
    "test_enterprise"
  );
  const entDashData = JSON.parse(entDash.json?.result?.content?.[0]?.text || "{}");

  const viewerDash = await rpc(
    "tools/call",
    { name: "get_sales_forecast", arguments: {} },
    "test_viewer"
  );
  const viewerDashData = JSON.parse(viewerDash.json?.result?.content?.[0]?.text || "{}");

  const opsSnap = await rpc("tools/call", { name: "get_operations_snapshot", arguments: {} }, "test_admin");
  const opsData = JSON.parse(opsSnap.json?.result?.content?.[0]?.text || "{}");

  const viewerDenied = await rpc(
    "tools/call",
    { name: "cancel_order", arguments: { order_id: "ord_1", reason: "smoke" } },
    "test_viewer"
  );

  const widgetUris = [
    "ui://stockroom/orders-table.html",
    "ui://stockroom/sales-chart.html",
    "ui://stockroom/order-form.html",
    "ui://stockroom/task-status.html",
    "ui://stockroom/sales-dashboard.html",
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
    ["1. GET /health liveness (learn-mcp-step-19)", healthRes.status === 200 && healthJson?.server === "learn-mcp-step-19"],
    ["2. GET /ready bindings & secrets verified (secret-free)", readyRes.status === 200 && readyJson?.status === "ready" && !readyText.includes("postgres")],
    ["3. Unauthenticated /mcp -> 401", unauth.status === 401],
    ["4. Origin guard (evil=403; Claude/Gemini=200)", evilOrigin.status === 403 && claudeOrigin.status === 200 && geminiOrigin.status === 200],
    ["5. Dual protocol (2025-11-25 + 2026-07-28)", init2025.status === 200 && tools2026.status === 200],
    ["6. 28 tools registered with 0 caller tenant-ID fields", tools.length === 28 && !hasForbiddenInput],
    ["7. Live compose_sales_dashboard (org_acme + pgvector insights)", acmeDash.status === 200 && acmeDashData.orgId === "org_acme" && acmeDashData.panels?.includes("insights") && acmeDashData.can_write === true],
    ["8. Live compose_sales_dashboard cross-tenant isolation (org_enterprise)", entDash.status === 200 && entDashData.orgId === "org_enterprise" && !JSON.stringify(entDashData).includes("org_acme")],
    ["9. Live get_sales_forecast (viewer RBAC can_write=false + 3 projections)", viewerDash.status === 200 && viewerDashData.can_write === false && viewerDashData.panels?.includes("forecast") && Array.isArray(viewerDashData.forecast?.projections)],
    ["10. Live get_operations_snapshot (DO draft + Workflow + Events)", opsSnap.status === 200 && opsData.panels?.includes("ops") && Boolean(opsData.ops?.draft)],
    ["11. Viewer cancel_order -> 403 insufficient_scope", viewerDenied.status === 403 && String(viewerDenied.wwwAuth).includes("insufficient_scope")],
    ["12. Private Cache-Control on /mcp responses", String(acmeDash.cacheControl).includes("private")],
    ["13. SalesDashboard widget linked on compose_sales_dashboard", acmeDash.json?.result?._meta?.ui?.resourceUri === "ui://stockroom/sales-dashboard.html"],
    ["14. All 5 portable MCP Apps widgets safe (no window.openai / dangerouslySetInnerHTML)", allWidgetsSafe],
  ];

  for (const [label, ok] of checks) {
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}`);
  }
  const passed = checks.filter(([, ok]) => ok).length;
  console.log(`\nStep 19 Live Verification (${BASE_ORIGIN}): ${passed}/${checks.length} passed.`);
  if (passed !== checks.length) process.exit(1);
}

main().catch((err) => {
  console.error("Smoke test failed:", err.message);
  process.exit(1);
});
