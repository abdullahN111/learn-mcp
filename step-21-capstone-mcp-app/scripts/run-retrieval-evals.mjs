#!/usr/bin/env node
/**
 * Retrieval Precision, Citation & Cross-Tenant Abstention Eval Runner (Step 21 Capstone)
 * Runs against live `/mcp` (`--live`) or verifies the eval dataset structure locally.
 */
import fs from "node:fs";
import path from "node:path";

const live = process.argv.includes("--live");
const baseUrl = process.env.EVAL_MCP_URL || "https://learn-mcp-step-21.abddev.workers.dev/mcp";
const cases = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "evals/retrieval-evals.json"), "utf8"));

async function queryLive(org, query) {
  const token = org === "org_enterprise" ? "test_enterprise" : "test_admin";
  const res = await fetch(baseUrl, {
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
  console.log(`Loaded ${cases.length} retrieval & abstention eval cases (${live ? baseUrl : "schema-check"}).`);
  let passed = 0;
  for (const c of cases) {
    if (!live) {
      const valid = Boolean(c.id && c.org && c.query && typeof c.expect_abstain === "boolean");
      if (valid) passed++;
      console.log(`  [${valid ? "PASS" : "FAIL"}] ${c.id} (${c.org}) expect_abstain=${c.expect_abstain}`);
      continue;
    }
    const out = await queryLive(c.org, c.query);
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
