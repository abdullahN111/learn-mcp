#!/usr/bin/env node
/**
 * 12-Point Production & Staging Smoke + Cross-Client Compatibility Suite (Step 18)
 *
 * Usage:
 *   node scripts/smoke-test.mjs https://learn-mcp-step-18.abddev.workers.dev
 *   SMOKE_BASE_URL=https://learn-mcp-step-18-staging.abddev.workers.dev npm run smoke
 */

const rawBase =
  process.argv[2] ||
  process.env.SMOKE_BASE_URL ||
  "https://learn-mcp-step-18.abddev.workers.dev";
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
    raw: text,
  };
}

async function main() {
  console.log(`Running 12-point smoke & cross-client verification against ${BASE_ORIGIN} ...`);

  // 1. /health liveness probe
  const healthRes = await fetch(`${BASE_ORIGIN}/health`);
  const healthJson = await healthRes.json();

  // 2. /ready binding & secret readiness probe (must NOT leak secrets)
  const readyRes = await fetch(`${BASE_ORIGIN}/ready`);
  const readyText = await readyRes.text();
  let readyJson = null;
  try {
    readyJson = JSON.parse(readyText);
  } catch {}

  // 3. OAuth metadata discovery (Claude.ai / ChatGPT / Gemini DCR)
  const [prmRes, asmRes] = await Promise.all([
    fetch(`${BASE_ORIGIN}/.well-known/oauth-protected-resource`),
    fetch(`${BASE_ORIGIN}/.well-known/oauth-authorization-server`),
  ]);
  const prmJson = await prmRes.json();
  const asmJson = await asmRes.json();

  // 4. Unauthenticated /mcp -> 401 + WWW-Authenticate
  const unauth = await rpc("tools/list", {}, null);

  // 5. Cross-client Origin checks: evil blocked (403), Claude & Gemini & ChatGPT allowed (200)
  const evilOrigin = await rpc("tools/list", {}, "test_admin", {
    Origin: "https://evil.example.com",
  });
  const claudeOrigin = await rpc("tools/list", {}, "test_admin", {
    Origin: "https://claude.ai",
  });
  const geminiOrigin = await rpc("tools/list", {}, "test_admin", {
    Origin: "https://gemini.google.com",
  });
  const chatgptOrigin = await rpc("tools/list", {}, "test_admin", {
    Origin: "https://chatgpt.com",
  });

  // 6. Dual-protocol compatibility (2025-11-25 & 2026-07-28)
  const init2025 = await rpc(
    "initialize",
    {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "smoke-2025", version: "1.0.0" },
    },
    "test_admin",
    { "MCP-Protocol-Version": "2025-11-25" }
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
    {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
    }
  );

  // 7. 25 tools registered, zero tenant-ID input fields
  const tools = claudeOrigin.json?.result?.tools || [];
  const hasForbiddenInput = tools.some((t) =>
    Object.keys(t.inputSchema?.properties || {}).some((k) =>
      ["orgId", "org_id", "userId", "user_id", "tenantId", "tenant_id"].includes(k)
    )
  );

  // 8 & 9. Live Neon forced-RLS isolation: org_acme vs org_enterprise
  const acmeOrders = await rpc("tools/call", { name: "list_orders", arguments: { limit: 3 } }, "test_admin");
  const entOrders = await rpc("tools/call", { name: "list_orders", arguments: { limit: 3 } }, "test_enterprise");
  const acmeData = JSON.parse(acmeOrders.json?.result?.content?.[0]?.text || "{}");
  const entData = JSON.parse(entOrders.json?.result?.content?.[0]?.text || "{}");

  // 10. Least-privilege scope denial (viewer -> cancel_order -> 403 insufficient_scope)
  const viewerDenied = await rpc(
    "tools/call",
    { name: "cancel_order", arguments: { order_id: "ord_1", reason: "smoke" } },
    "test_viewer"
  );

  // 11. Live Neon audit logs (admin) + private cache header
  const auditRes = await rpc("tools/call", { name: "list_audit_logs", arguments: { limit: 5 } }, "test_admin");
  const auditData = JSON.parse(auditRes.json?.result?.content?.[0]?.text || "{}");

  // 12. All 4 MCP Apps widgets served with standard MIME type & zero client-specific window.openai
  const widgetUris = [
    "ui://stockroom/orders-table.html",
    "ui://stockroom/sales-chart.html",
    "ui://stockroom/order-form.html",
    "ui://stockroom/task-status.html",
  ];
  const widgetChecks = await Promise.all(
    widgetUris.map((uri) => rpc("resources/read", { uri }, "test_admin"))
  );
  const allWidgetsPortable = widgetChecks.every((w) => {
    const item = w.json?.result?.contents?.[0];
    return (
      w.status === 200 &&
      item?.mimeType === "text/html;profile=mcp-app" &&
      typeof item?.text === "string" &&
      item.text.length > 1000 &&
      !item.text.includes("window.openai")
    );
  });

  const checks = [
    [
      "1. GET /health liveness",
      healthRes.status === 200 &&
        healthJson?.status === "ok" &&
        healthJson?.server === "learn-mcp-step-18",
    ],
    [
      "2. GET /ready bindings & secrets verified (secret-free)",
      readyRes.status === 200 &&
        readyJson?.status === "ready" &&
        readyJson?.missing?.length === 0 &&
        !readyText.includes("postgresql://") &&
        !readyText.includes("postgres://"),
    ],
    [
      "3. OAuth protected-resource & DCR metadata",
      prmRes.status === 200 &&
        asmRes.status === 200 &&
        prmJson?.resource === MCP_URL &&
        Boolean(asmJson?.registration_endpoint),
    ],
    [
      "4. Unauthenticated /mcp -> 401 + WWW-Authenticate",
      unauth.status === 401 && String(unauth.wwwAuth).includes("oauth-protected-resource"),
    ],
    [
      "5. Origin guard (evil=403; Claude/Gemini/ChatGPT=200)",
      evilOrigin.status === 403 &&
        claudeOrigin.status === 200 &&
        geminiOrigin.status === 200 &&
        chatgptOrigin.status === 200,
    ],
    [
      "6. Dual protocol (2025-11-25 initialize + 2026-07-28 tools/list)",
      init2025.status === 200 &&
        init2025.json?.result?.serverInfo?.name === "learn-mcp-step-18" &&
        tools2026.status === 200 &&
        tools2026.json?.result?.tools?.length === 25,
    ],
    [
      "7. 25 tools registered with zero caller tenant-ID fields",
      tools.length === 25 && !hasForbiddenInput,
    ],
    [
      "8. Live Neon forced-RLS list_orders (org_acme)",
      acmeOrders.status === 200 &&
        !acmeOrders.json?.result?.isError &&
        acmeData.orgId === "org_acme",
    ],
    [
      "9. Live Neon cross-tenant isolation (org_enterprise)",
      entOrders.status === 200 &&
        !entOrders.json?.result?.isError &&
        entData.orgId === "org_enterprise" &&
        !JSON.stringify(entData).includes("org_acme"),
    ],
    [
      "10. Least-privilege viewer cancel_order -> 403 insufficient_scope",
      viewerDenied.status === 403 && String(viewerDenied.wwwAuth).includes("insufficient_scope"),
    ],
    [
      "11. Live Neon audit logs + Cache-Control: private, no-store",
      auditRes.status === 200 &&
        Array.isArray(auditData.logs) &&
        String(auditRes.cacheControl).includes("private"),
    ],
    [
      "12. All 4 portable MCP Apps widgets (text/html;profile=mcp-app, no window.openai)",
      allWidgetsPortable,
    ],
  ];

  for (const [label, ok] of checks) {
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}`);
  }
  const passed = checks.filter(([, ok]) => ok).length;
  console.log(`\nSmoke & Cross-Client Verification (${BASE_ORIGIN}): ${passed}/${checks.length} passed.`);
  if (passed !== checks.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Smoke test failed:", err.message);
  process.exit(1);
});
