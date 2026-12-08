#!/usr/bin/env node
/**
 * Retrieval Precision, Citation & Cross-Tenant Abstention Eval Runner (Step 21 Capstone)
 * Authenticates via real Better Auth email+password sign-in (never hardcoded test tokens).
 */
import fs from "node:fs";
import path from "node:path";

const live = process.argv.includes("--live");
const baseOrigin = (process.env.EVAL_BASE_URL || "https://learn-mcp-step-21.abddev.workers.dev").replace(/\/mcp\/?$/, "").replace(/\/+$/, "");
const mcpUrl = `${baseOrigin}/mcp`;
const cases = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "evals/retrieval-evals.json"), "utf8"));

async function signIn(email, password) {
  const res = await fetch(`${baseOrigin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseOrigin },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json();
  if (!res.ok || !data?.token) throw new Error(`Sign-in failed for ${email}: HTTP ${res.status}`);
  return data.token;
}

async function queryLive(token, query) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_supplier_terms", arguments: { query } },
    }),
  });
  const text = await res.text();
  const line = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
  const rpc = JSON.parse(line ? line.slice(6) : text);
  return JSON.parse(rpc.result.content[0].text);
}

async function main() {
  console.log(`Loaded ${cases.length} retrieval & abstention eval cases (${live ? mcpUrl : "schema-check"}).`);
  let tokens = {};
  if (live) {
    tokens = {
      org_acme: await signIn("alice@acme.example.com", "StockroomAcme2026!"),
      org_enterprise: await signIn("ceo@enterprise.example.com", "StockroomEnt2026!"),
    };
  }
  let passed = 0;
  for (const c of cases) {
    if (!live) {
      const valid = Boolean(c.id && c.org && c.query && typeof c.expect_abstain === "boolean");
      if (valid) passed++;
      console.log(`  [${valid ? "PASS" : "FAIL"}] ${c.id} (${c.org}) expect_abstain=${c.expect_abstain}`);
      continue;
    }
    const out = await queryLive(tokens[c.org], c.query);
    const abstainOk = out.abstained === c.expect_abstain;
    const docOk = c.expect_abstain
      ? (out.citations?.length ?? 0) === 0
      : (out.citations || []).some((h) => h.doc_title === c.expect_doc && h.line_start > 0);
    const ok = abstainOk && docOk;
    if (ok) passed++;
    console.log(
      `  [${ok ? "PASS" : "FAIL"}] ${c.id} (${c.org}) abstained=${out.abstained} top=${out.citations?.[0]?.citation || "none"}`
    );
  }
  console.log(`\nRetrieval Eval Audit: ${passed}/${cases.length} passed.`);
  if (passed !== cases.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
