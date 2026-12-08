#!/usr/bin/env node
/**
 * 16-Point Live Verification for Stockroom Inventory (Step 21 Capstone)
 *
 * Authenticates ONLY through real Better Auth email + password sign-in (/api/auth/sign-in/email)
 * and explicitly verifies that hardcoded `test_admin` / `test_enterprise` tokens return 401!
 */
const rawBase =
  process.argv[2] ||
  process.env.SMOKE_BASE_URL ||
  "https://learn-mcp-step-21.abddev.workers.dev";
const BASE_ORIGIN = rawBase.replace(/\/mcp\/?$/, "").replace(/\/+$/, "");
const MCP_URL = `${BASE_ORIGIN}/mcp`;

async function signInBetterAuth(email, password) {
  const res = await fetch(`${BASE_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) {
    throw new Error(`Better Auth sign-in failed for ${email} (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }
  return data.token;
}

async function rpc(method, params, token, headers = {}) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: headers.Accept || "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "MCP-Protocol-Version": "2025-11-25",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  const line = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
  let json = null;
  try {
    json = JSON.parse(line ? line.slice(6) : text);
  } catch {}
  return { status: res.status, cacheControl: res.headers.get("cache-control"), acao: res.headers.get("access-control-allow-origin"), json, raw: text };
}

const safeParse = (s) => {
  try {
    return JSON.parse(s || "{}");
  } catch {
    return { raw: s };
  }
};

async function main() {
  console.log(`Running 16-point Step 21 live verification (Real Better Auth + Hyperdrive) against ${BASE_ORIGIN} ...`);

  const healthRes = await fetch(`${BASE_ORIGIN}/health`);
  const healthJson = await healthRes.json();
  const readyRes = await fetch(`${BASE_ORIGIN}/ready`);
  const readyText = await readyRes.text();
  const readyJson = JSON.parse(readyText);

  // Confirm backdoor tokens are REJECTED (401)!
  const unauth = await rpc("tools/list", {}, null);
  const backdoorAdmin = await rpc("tools/list", {}, "test_admin");
  const backdoorEnt = await rpc("tools/list", {}, "test_enterprise");

  // Confirm authorize page demands real email + password (no radio buttons)
  const authPageRes = await fetch(`${BASE_ORIGIN}/api/auth/oauth2/authorize?redirect_uri=https%3A%2F%2Fclaude.ai%2Fcallback&state=s1`);
  const authPageHtml = await authPageRes.text();

  // Sign in via real Better Auth email + password!
  const aliceToken = await signInBetterAuth("alice@acme.example.com", "StockroomAcme2026!");
  const bobToken = await signInBetterAuth("bob@acme.example.com", "StockroomBob2026!");
  const ceoToken = await signInBetterAuth("ceo@enterprise.example.com", "StockroomEnt2026!");

  const badWebhook = await fetch(`${BASE_ORIGIN}/webhooks/stripe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1700000000,v1=invalid" },
    body: JSON.stringify({ id: "evt_smoke_21_bad", type: "checkout.session.completed", created: 1, data: { object: {} } }),
  });

  const optChatGpt = await fetch(MCP_URL, { method: "OPTIONS", headers: { Origin: "https://chatgpt.com" } });
  const evilOrigin = await rpc("tools/list", {}, aliceToken, { Origin: "https://evil.example.com" });
  const chatGptList = await rpc("tools/list", {}, aliceToken, { Origin: "https://chatgpt.com", Accept: "application/json" });
  const tools = chatGptList.json?.result?.tools || [];
  const hasForbiddenInput = tools.some((t) =>
    Object.keys(t.inputSchema?.properties || {}).some((k) =>
      ["orgId", "org_id", "userId", "user_id", "tenantId", "tenant_id"].includes(k)
    )
  );

  const acmeInv = await rpc("tools/call", { name: "list_inventory", arguments: {} }, aliceToken);
  const acmeInvData = safeParse(acmeInv.json?.result?.content?.[0]?.text);

  const entInv = await rpc("tools/call", { name: "list_inventory", arguments: {} }, ceoToken);
  const entInvData = safeParse(entInv.json?.result?.content?.[0]?.text);

  const dash = await rpc(
    "tools/call",
    { name: "compose_inventory_dashboard", arguments: { intent: "policy_and_stock_audit", policy_query: "crushed cartons credit" } },
    aliceToken
  );
  const dashData = safeParse(dash.json?.result?.content?.[0]?.text);

  const acmeSearchEnt = await rpc(
    "tools/call",
    { name: "search_supplier_terms", arguments: { query: "Nordic Cold-Chain cryogenic courier SLA" } },
    aliceToken
  );
  const acmeSearchEntData = safeParse(acmeSearchEnt.json?.result?.content?.[0]?.text);

  const staffApprove = await rpc(
    "tools/call",
    { name: "approve_purchase_order", arguments: { po_id: "po_acme_seed_01", decision: "approve" } },
    bobToken
  );

  const acmePlan = await rpc("tools/call", { name: "get_my_plan", arguments: {} }, aliceToken);
  const acmePlanData = safeParse(acmePlan.json?.result?.content?.[0]?.text);

  const adminUpgrade = await rpc("tools/call", { name: "upgrade_plan", arguments: { target_plan: "team" } }, aliceToken);
  const adminUpgradeData = safeParse(adminUpgrade.json?.result?.content?.[0]?.text);

  const widgetUris = [
    "ui://stockroom-inv/stock-table.html",
    "ui://stockroom-inv/reorder-form.html",
    "ui://stockroom-inv/po-card.html",
    "ui://stockroom-inv/inventory-dashboard.html",
    "ui://stockroom-inv/plan-usage.html",
  ];
  const widgetChecks = await Promise.all(widgetUris.map((uri) => rpc("resources/read", { uri }, aliceToken)));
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
    ["1. GET /health (learn-mcp-step-21)", healthRes.status === 200 && healthJson?.server === "learn-mcp-step-21"],
    ["2. GET /ready Hyperdrive + D1 + Stripe ready (secret-free)", readyRes.status === 200 && readyJson?.status === "ready" && readyJson?.checks?.hyperdrive_binding === true && readyJson?.checks?.stripe_test_mode_configured === true && !readyText.includes("sk_test_") && !readyText.includes("whsec_")],
    ["3. Backdoor tokens test_admin/test_enterprise & unauth rejected (401)", unauth.status === 401 && backdoorAdmin.status === 401 && backdoorEnt.status === 401],
    ["4. OAuth authorize page requires email + password (no radio buttons)", authPageRes.status === 200 && authPageHtml.includes('type="email"') && authPageHtml.includes('type="password"') && !authPageHtml.includes('type="radio"')],
    ["5. ChatGPT Origin + Accept: application/json + OPTIONS CORS (200/204; evil=403)", optChatGpt.status === 204 && evilOrigin.status === 403 && chatGptList.status === 200 && chatGptList.acao === "https://chatgpt.com"],
    ["6. 28 Stockroom Inventory tools registered with 0 tenant-ID inputs", tools.length === 28 && !hasForbiddenInput],
    ["7. POST /webhooks/stripe rejects invalid signature (400)", badWebhook.status === 400],
    ["8. Live Hyperdrive 3NF list_inventory (org_acme via Better Auth)", acmeInv.status === 200 && acmeInvData.orgId === "org_acme" && acmeInvData.total_skus === 5 && acmeInv.json?.result?._meta?.ui?.resourceUri === "ui://stockroom-inv/stock-table.html"],
    ["9. Live cross-tenant isolation via Hyperdrive RLS (org_enterprise only)", entInv.status === 200 && entInvData.orgId === "org_enterprise" && entInv.raw.includes("ENT-SENS-900") && !entInv.raw.includes("SKU-SCAN-100")],
    ["10. Live compose_inventory_dashboard renders KPIs + grounded insights", dash.status === 200 && dashData.kpis?.low_stock_skus >= 1 && (dashData.insights?.length ?? 0) > 0],
    ["11. Cross-tenant semantic retrieval abstains cleanly (0 citations)", acmeSearchEnt.status === 200 && acmeSearchEntData.abstained === true && (acmeSearchEntData.citations?.length ?? 0) === 0],
    ["12. RBAC blocks stockroom clerk (bob) from approve_purchase_order (403)", staffApprove.status === 403],
    ["13. Live get_my_plan returns Neon plan + DO usage + PlanUsage widget", acmePlan.status === 200 && acmePlanData.orgId === "org_acme" && acmePlan.json?.result?._meta?.ui?.resourceUri === "ui://stockroom-inv/plan-usage.html"],
    ["14. Admin upgrade_plan creates REAL Stripe test Checkout session (cs_test_...)", adminUpgrade.status === 200 && !adminUpgrade.json?.result?.isError && String(adminUpgradeData.session_id).startsWith("cs_test_") && String(adminUpgradeData.checkout_url).startsWith("https://checkout.stripe.com/")],
    ["15. Private Cache-Control on /mcp responses", String(acmeInv.cacheControl).includes("private")],
    ["16. All 5 portable MCP Apps widgets safe", allWidgetsSafe],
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
