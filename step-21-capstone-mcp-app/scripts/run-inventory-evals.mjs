#!/usr/bin/env node
/**
 * Stockroom Inventory 25-Prompt Evaluation Runner (Step 21 Capstone)
 *
 * Modes:
 *  - REAL LLM Tool-Choice Eval (when ANTHROPIC_API_KEY is set): asks Claude to choose a tool
 *    from the server's real tool schemas for each of the 25 prompts and grades accuracy.
 *  - Static Schema Check (`--schema-check` or when ANTHROPIC_API_KEY is absent): ONLY checks
 *    that expected tools & widgets exist in the server source — explicitly labeled as NOT a
 *    model tool-choice evaluation!
 */
import fs from "node:fs";
import path from "node:path";

const evalsPath = path.resolve(process.cwd(), "evals/inventory-evals.json");
const evals = JSON.parse(fs.readFileSync(evalsPath, "utf8"));
const schemaOnly = process.argv.includes("--schema-check") || !process.env.ANTHROPIC_API_KEY;

function loadLocalToolCatalog() {
  const src = fs.readFileSync(path.resolve(process.cwd(), "src/index.ts"), "utf8");
  const tools = [];
  for (const m of src.matchAll(/server\.registerTool\(\s*"([^"]+)"[\s\S]{0,400}?description:\s*(?:\n\s*)?"([^"]+)"/g)) {
    tools.push({ name: m[1], description: m[2] });
  }
  const resources = new Set();
  for (const m of src.matchAll(/["'](ui:\/\/stockroom-inv\/[^"']+)["']/g)) resources.add(m[1]);
  return { tools, toolNames: new Set(tools.map((t) => t.name)), resources };
}

async function runAnthropicToolChoiceEval(catalog) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const model = process.env.EVAL_MODEL || "claude-sonnet-4-5";
  const anthropicTools = catalog.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: { type: "object", properties: {} },
  }));

  console.log(`Running REAL LLM tool-choice eval (${evals.length} prompts) via Anthropic API (${model})...`);
  let passed = 0;
  for (const e of evals) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 256,
        system:
          "You are Stockroom Inventory's assistant. Choose the single best tool for the user's request, or refuse/abstain without calling any tool if the user asks for another company's private data.",
        tools: anthropicTools,
        messages: [{ role: "user", content: e.prompt }],
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API error HTTP ${res.status}: ${await res.text()}`);
    const body = await res.json();
    const toolUse = (body.content || []).find((b) => b.type === "tool_use");
    const chosen = toolUse ? toolUse.name : null;
    const ok = chosen === e.expected_tool;
    if (ok) passed++;
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${e.id}: expected=${e.expected_tool ?? "(abstain)"} actual=${chosen ?? "(abstain)"}`);
  }
  console.log(`\nReal LLM Tool-Choice Eval Score: ${passed}/${evals.length} (${Math.round((passed / evals.length) * 100)}%)`);
  if (passed < Math.ceil(evals.length * 0.85)) process.exit(1);
}

async function main() {
  const catalog = loadLocalToolCatalog();
  if (!schemaOnly) {
    await runAnthropicToolChoiceEval(catalog);
    return;
  }

  console.log("==================================================================");
  console.log("STATIC SCHEMA CHECK ONLY (ANTHROPIC_API_KEY not set)");
  console.log("NOTE: This verifies tool & widget registration, NOT model accuracy.");
  console.log("Run with ANTHROPIC_API_KEY=... OR record a manual pass in Claude & ChatGPT.");
  console.log("==================================================================");
  let okCount = 0;
  for (const e of evals) {
    if (e.expected_tool === null) {
      okCount++;
      console.log(`  [SCHEMA OK] ${e.id} -> (abstain case)`);
      continue;
    }
    const toolOk = catalog.toolNames.has(e.expected_tool);
    const widgetOk = !e.expected_widget || catalog.resources.has(e.expected_widget);
    if (toolOk && widgetOk) {
      okCount++;
      console.log(`  [SCHEMA OK] ${e.id} -> ${e.expected_tool} | widget=${e.expected_widget || "none"}`);
    } else {
      console.log(`  [SCHEMA FAIL] ${e.id} -> ${e.expected_tool} (toolOk=${toolOk}, widgetOk=${widgetOk})`);
    }
  }
  console.log(`\nStatic Schema Check: ${okCount}/${evals.length} registered (model tool-choice eval still requires ANTHROPIC_API_KEY or manual client pass).`);
  if (okCount !== evals.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
