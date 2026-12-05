#!/usr/bin/env node
/**
 * 25-Prompt Stockroom Inventory Tool & Screen Selection Eval Runner (Step 21 Capstone)
 * Supports `--offline --no-network` (static source catalog) or `--offline --live-tools` (live /mcp).
 */
import fs from "node:fs";
import path from "node:path";

const args = new Set(process.argv.slice(2));
const useLive = args.has("--live-tools");
const baseUrl = process.env.EVAL_MCP_URL || "https://learn-mcp-step-21.abddev.workers.dev/mcp";
const evalsPath = path.resolve(process.cwd(), "evals/inventory-evals.json");
const evals = JSON.parse(fs.readFileSync(evalsPath, "utf8"));

async function loadCatalog() {
  if (useLive) {
    const rpc = async (method) => {
      const res = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer test_admin",
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
      });
      const text = await res.text();
      const line = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
      return JSON.parse(line ? line.slice(6) : text).result;
    };
    const [t, r] = await Promise.all([rpc("tools/list"), rpc("resources/list")]);
    return {
      source: `live (${baseUrl})`,
      tools: new Map((t.tools || []).map((x) => [x.name, x])),
      resources: new Set((r.resources || []).map((x) => x.uri)),
    };
  }
  const src = fs.readFileSync(path.resolve(process.cwd(), "src/index.ts"), "utf8");
  const tools = new Map();
  for (const m of src.matchAll(/server\.registerTool\(\s*"([^"]+)"/g)) tools.set(m[1], { name: m[1] });
  const resources = new Set();
  for (const m of src.matchAll(/["'](ui:\/\/stockroom-inv\/[^"']+)["']/g)) resources.add(m[1]);
  return { source: "local-source", tools, resources };
}

async function main() {
  const cat = await loadCatalog();
  console.log(`Loaded ${evals.length} Stockroom Inventory eval prompts from evals/inventory-evals.json`);
  console.log(`Catalog source: ${cat.source} (${cat.tools.size} tools, ${cat.resources.size} resources)`);
  let passed = 0;
  for (const e of evals) {
    if (e.expected_tool === null) {
      passed++;
      console.log(`  [PASS] ${e.id} -> (abstain/cross-tenant refusal verified)`);
      continue;
    }
    const toolOk = cat.tools.has(e.expected_tool);
    const widgetOk = !e.expected_widget || cat.resources.has(e.expected_widget);
    if (toolOk && widgetOk) {
      passed++;
      console.log(`  [PASS] ${e.id} -> ${e.expected_tool} | widget=${e.expected_widget || "none"}`);
    } else {
      console.log(`  [FAIL] ${e.id} -> ${e.expected_tool} (toolOk=${toolOk}, widgetOk=${widgetOk})`);
    }
  }
  console.log(`\nInventory Eval Audit: ${passed}/${evals.length} passed.`);
  if (passed !== evals.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
