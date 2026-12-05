#!/usr/bin/env node
/**
 * 16-Point Live Smoke, Multi-Tenancy, Workflow, Retrieval & Billing Verification (Step 21 Capstone)
 */
const rawBase =
  process.argv[2] ||
  process.env.SMOKE_BASE_URL ||
  "https://learn-mcp-step-21.abddev.workers.dev";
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
  return { status: res.status, cacheControl: res.headers.get("cache-control"), json, raw: text };
}

const safeParse = (s) => {
  try {
    return JSON.parse(s || "{}");
  } catch {
    return { raw: s };
  }
};

async function main() {
  console.log(`Running 16-point Step 21 live Stockroom Inventory verification against ${BASE_ORIGIN} ...`);

  const healthRes = await fetch(`${BASE_ORIGIN}/health`);
  const healthJson = await healthRes.json();
  const readyRes = await fetch(`${BASE_ORIGIN}/ready`);
  const readyText = await readyRes.text();
  const readyJson = JSON.parse(readyText);

  const badWebhook = await fetch(`${BASE_ORIGIN}/webhooks/stripe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1700000000,v1=invalid" },
    body: JSON.stringify({ id: "evt_smoke_21_bad", type: "checkout.session.completed", created: 1, data: { object: {} } }),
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

  const acmeInv = await rpc("tools/call", { name: "list_inventory", arguments: {} }, "test_admin");
  const acmeInvData = safeParse(acmeInv.json?.result?.content?.[0]?.text);

  const entInv = await rpc("tools/call", { name: "list_inventory", arguments: {} }, "test_enterprise");
  const entInvData = safeParse(entInv.json?.result?.content?.[0]?.text);

  const dash = await rpc(
    "tools/call",
    { name: "compose_inventory_dashboard", arguments: { intent: "policy_and_stock_audit", policy_query: "crushed cartons credit" } },
    "test_admin"
  );
  const dashData = safeParse(dash.json?.result?.content?.[0]?.text);

  const acmeSearchEnt = await rpc(
    "tools/call",
    { name: "search_supplier_terms", arguments: { query: "Nordic Cold-Chain cryogenic courier SLA" } },
    "test_admin"
  );
  const acmeSearchEntData = safeParse(acmeSearchEnt.json?.result?.content?.[0]?.text);

  const staffApprove = await rpc(
    "tools/call",
    { name: "approve_purchase_order", arguments: { po_id: "po_acme_seed_01", decision: "approve" } },
    "test_staff"
  );

  const acmePlan = await rpc("tools/call", { name: "get_my_plan", arguments: {} }, "test_admin");
  const acmePlanData = safeParse(acmePlan.json?.result?.content?.[0]?.text);

  const adminUpgrade = await rpc("tools/call", { name: "upgrade_plan", arguments: { target_plan: "team" } }, "test_admin");
  const adminUpgradeData = safeParse(adminUpgrade.json?.result?.content?.[0]?.text);

  const widgetUris = [
    "ui://stockroom-inv/stock-table.html",
    "ui://stockroom-inv/reorder-form.html",
    "ui://stockroom-inv/po-card.html",
    "ui://stockroom-inv/inventory-dashboard.html",
    "ui://stockroom-inv/plan-usage.html",
  ];
  const widgetChecks = await Promise.all(widgetUris.map((uri) => rpc("resources/read", { uri }, "test_admin")));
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

  const skillRes = await rpc("resources/read", { uri: "skill://stockroom-inv/weekly-reorder-review/SKILL.md" }, "test_admin");

  const checks = [
    ["1. GET /health (learn-mcp-step-21 — Stockroom Inventory)", healthRes.status === 200 && healthJson?.server === "learn-mcp-step-21"],
    ["2. GET /ready all bindings + Stripe test mode ready (secret-free)", readyRes.status === 200 && readyJson?.status === "ready" && readyJson?.checks?.stripe_test_mode_configured === true && !readyText.includes("sk_test_") && !readyText.includes("whsec_")],
    ["3. POST /webhooks/stripe rejects invalid signature (400)", badWebhook.status === 400],
    ["4. Unauthenticated /mcp -> 401", unauth.status === 401],
    ["5. Origin guard (evil=403; Claude/Gemini=200)", evilOrigin.status === 403 && claudeOrigin.status === 200 && geminiOrigin.status === 200],
    ["6. 28 Stockroom Inventory tools registered with 0 tenant-ID inputs", tools.length === 28 && !hasForbiddenInput],
    ["7. Live 3NF list_inventory (org_acme) derives on_hand & StockTable widget", acmeInv.status === 200 && acmeInvData.orgId === "org_acme" && acmeInvData.total_skus === 5 && acmeInv.json?.result?._meta?.ui?.resourceUri === "ui://stockroom-inv/stock-table.html"],
    ["8. Live cross-tenant isolation (org_enterprise sees ENT-SENS-900 only)", entInv.status === 200 && entInvData.orgId === "org_enterprise" && entInv.raw.includes("ENT-SENS-900") && !entInv.raw.includes("SKU-SCAN-100")],
    ["9. Live compose_inventory_dashboard renders KPIs + grounded supplier insights", dash.status === 200 && dashData.kpis?.low_stock_skus >= 1 && (dashData.insights?.length ?? 0) > 0 && dash.json?.result?._meta?.ui?.resourceUri === "ui://stockroom-inv/inventory-dashboard.html"],
    ["10. Cross-tenant semantic retrieval abstains cleanly (zero Enterprise leak)", acmeSearchEnt.status === 200 && acmeSearchEntData.abstained === true && (acmeSearchEntData.citations?.length ?? 0) === 0],
    ["11. RBAC blocks stockroom staff from manager-only approve_purchase_order (403)", staffApprove.status === 403],
    ["12. Live get_my_plan returns Neon plan + DO usage + PlanUsage widget", acmePlan.status === 200 && acmePlanData.orgId === "org_acme" && acmePlan.json?.result?._meta?.ui?.resourceUri === "ui://stockroom-inv/plan-usage.html"],
    ["13. Admin upgrade_plan creates REAL Stripe test Checkout session (cs_test_...)", adminUpgrade.status === 200 && !adminUpgrade.json?.result?.isError && String(adminUpgradeData.session_id).startsWith("cs_test_") && String(adminUpgradeData.checkout_url).startsWith("https://checkout.stripe.com/")],
    ["14. Private Cache-Control on /mcp responses", String(acmeInv.cacheControl).includes("private")],
    ["15. Weekly Reorder Review Skill served via MCP resources", skillRes.status === 200 && String(skillRes.json?.result?.contents?.[0]?.text || "").includes("Weekly Reorder Review Skill")],
    ["16. All 5 portable MCP Apps widgets safe (StockTable, ReorderForm, PoCard, Dashboard, PlanUsage)", allWidgetsSafe],
  ];

  for (const [label, ok] of checks) {
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}`);
  }
  const passed = checks.filter(([, ok]) => ok).length;
  console.log(`\nStep 21 Live Verification (${BASE_ORIGIN}): ${passed}/${checks.length} passed.`);
  if (passed !== checks.length) process.exit(1);
}

main().catch((err) => {
  console.error("Smoke test failed:", err.message);
  process.exit(1);
});
