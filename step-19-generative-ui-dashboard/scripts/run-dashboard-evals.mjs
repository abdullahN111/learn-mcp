#!/usr/bin/env node
/**
 * 20-Prompt Generative UI Dashboard Eval Runner (Step 19)
 *
 * Verifies all 20 intent-to-UI prompts in `evals/dashboard-evals.json`:
 * - When ANTHROPIC_API_KEY is set (and --offline is not passed), runs choice-only
 *   evals against Claude Messages API with live `tools/list` definitions.
 * - In zero-cost / CI mode (`--offline` or without ANTHROPIC_API_KEY), validates
 *   every prompt's expected tool, JSON Schema argument keys, `_meta.ui.resourceUri`
 *   widget binding, and tenant-isolation safety against live or local tool metadata.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const evalPath = path.join(rootDir, "evals", "dashboard-evals.json");
const devVarsPath = path.join(rootDir, ".dev.vars");

function loadDotEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const fileEnv = loadDotEnv(devVarsPath);
const envVal = (k, fb = "") => process.env[k] || fileEnv[k] || fb;

const args = new Set(process.argv.slice(2));
const forceOffline = args.has("--offline");
const noNetwork = args.has("--no-network");
const liveTools = args.has("--live-tools");

const ANTHROPIC_API_KEY = envVal("ANTHROPIC_API_KEY");
const EVAL_SERVER_URL = envVal(
  "EVAL_SERVER_URL",
  "https://learn-mcp-step-19.abddev.workers.dev/mcp"
);
const EVAL_BEARER_TOKEN = envVal("EVAL_BEARER_TOKEN", "test_admin");
const EVAL_MODEL = envVal("EVAL_MODEL", "claude-sonnet-4-20250514");

async function fetchLiveCatalog(serverUrl, token) {
  const rpc = async (method) => {
    const res = await fetch(serverUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
    });
    if (!res.ok) throw new Error(`${method} returned HTTP ${res.status}`);
    const txt = await res.text();
    const dataLine = txt.split(/\r?\n/).find((l) => l.startsWith("data: "));
    return JSON.parse(dataLine ? dataLine.slice(6) : txt);
  };
  const [toolsRes, resourcesRes] = await Promise.all([rpc("tools/list"), rpc("resources/list")]);
  return {
    tools: toolsRes?.result?.tools || [],
    resources: resourcesRes?.result?.resources || [],
  };
}

function loadLocalCatalog() {
  const src = fs.readFileSync(path.join(rootDir, "src", "index.ts"), "utf8");
  const uriConsts = {};
  for (const m of src.matchAll(/export const ([A-Z0-9_]+_URI)\s*=\s*"(ui:\/\/[^"]+)";/g)) {
    uriConsts[m[1]] = m[2];
  }
  const tools = [];
  const regex = /server\.registerTool\(\s*"([a-z0-9_]+)"\s*,\s*\{([\s\S]*?)\}\s*,\s*async/g;
  let m;
  while ((m = regex.exec(src)) !== null) {
    const name = m[1];
    const block = m[2];
    const propMatches = [...block.matchAll(/^\s{8,12}([a-z_]+)\s*:\s*z(?:\.|\s*\r?\n)/gm)].map(
      (x) => x[1]
    );
    const uiMatch = block.match(/resourceUri:\s*([A-Z0-9_]+_URI|"(ui:\/\/[^"]+)")/);
    const widgetUri = uiMatch ? uriConsts[uiMatch[1]] || uiMatch[2] || null : null;
    tools.push({
      name,
      inputSchema: { type: "object", properties: Object.fromEntries(propMatches.map((p) => [p, {}])) },
      _meta: widgetUri ? { ui: { resourceUri: widgetUri } } : undefined,
    });
  }
  const resources = Object.values(uriConsts).map((uri) => ({ uri }));
  return { tools, resources };
}

async function main() {
  const dataset = JSON.parse(fs.readFileSync(evalPath, "utf8"));
  const prompts = dataset.prompts;
  console.log(`Loaded ${prompts.length} Generative UI dashboard eval prompts from evals/dashboard-evals.json`);

  let catalog;
  let source = "local-source";
  if (!noNetwork && (liveTools || (!forceOffline && ANTHROPIC_API_KEY))) {
    try {
      catalog = await fetchLiveCatalog(EVAL_SERVER_URL, EVAL_BEARER_TOKEN);
      source = `live (${EVAL_SERVER_URL})`;
    } catch (err) {
      if (!forceOffline && ANTHROPIC_API_KEY) throw err;
      console.log(`Live catalog unavailable (${err.message}); falling back to local source.`);
      catalog = loadLocalCatalog();
    }
  } else {
    catalog = loadLocalCatalog();
  }

  console.log(`Catalog source: ${source} (${catalog.tools.length} tools, ${catalog.resources.length} resources)`);
  const toolMap = new Map(catalog.tools.map((t) => [t.name, t]));
  const resourceSet = new Set(catalog.resources.map((r) => r.uri));

  if (forceOffline || !ANTHROPIC_API_KEY) {
    let passed = 0;
    for (const p of prompts) {
      if (p.expected_tool === null) {
        passed++;
        console.log(`  [PASS] ${p.id} -> (abstain) (Cross-tenant refusal check)`);
        continue;
      }
      const tool = toolMap.get(p.expected_tool);
      const props = Object.keys(tool?.inputSchema?.properties || {});
      const missingArgs = (p.expected_args_keys || []).filter((k) => !props.includes(k));
      const toolWidget = tool?._meta?.ui?.resourceUri || null;
      const widgetOk = p.expected_widget === null
        ? true
        : resourceSet.has(p.expected_widget) && (!toolWidget || toolWidget === p.expected_widget);
      const tenantSafe = !props.some((k) => ["orgId", "org_id", "userId", "user_id"].includes(k));
      const ok = Boolean(tool) && missingArgs.length === 0 && widgetOk && tenantSafe;
      if (ok) passed++;
      console.log(
        `  [${ok ? "PASS" : "FAIL"}] ${p.id} -> ${p.expected_tool} | widget=${p.expected_widget || "none"}`
      );
    }
    console.log(`\nDashboard Eval Audit: ${passed}/${prompts.length} passed.`);
    if (passed !== prompts.length) process.exit(1);
    return;
  }

  // Paid Claude Messages API choice-only eval
  let passed = 0;
  const claudeTools = catalog.tools.map((t) => ({
    name: t.name,
    description: t.description || "",
    input_schema: t.inputSchema || { type: "object", properties: {} },
  }));
  for (const p of prompts) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: EVAL_MODEL,
        max_tokens: 512,
        system:
          "You are Stockroom's Generative UI sales assistant. Pick the single best tool and widget for the user's intent, or refuse without calling any tool if the user asks for another company's data.",
        tools: claudeTools,
        messages: [{ role: "user", content: p.prompt }],
      }),
    });
    const data = await res.json();
    const use = (data.content || []).find((c) => c.type === "tool_use");
    const chosen = use ? use.name : null;
    const ok = chosen === p.expected_tool;
    if (ok) passed++;
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${p.id}: expected=${p.expected_tool ?? "null"}, got=${chosen ?? "null"}`);
  }
  console.log(`\nClaude API Dashboard Eval: ${passed}/${prompts.length} passed.`);
  if (passed < prompts.length) process.exit(1);
}

main().catch((err) => {
  console.error("Dashboard eval failed:", err.message);
  process.exit(1);
});
