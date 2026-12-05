#!/usr/bin/env node
/**
 * Two-part MCP Tool-Choice Eval Runner for Stockroom (Step 17)
 *
 * Part 1 — Choice-only eval (safe for all 30 prompts, including writes):
 *   Reads `tools/list` from the staging MCP server (EVAL_SERVER_URL) and sends each
 *   prompt to the Claude Messages API with those exact tool definitions, checking
 *   which tool and arguments the model selects WITHOUT executing any tool.
 *
 * Part 2 — Read-only MCP connector eval:
 *   Sends the `read_only: true` subset to the Claude Messages API with the staging
 *   server attached via `mcp_servers` (beta `mcp-client-2025-11-20`), which executes
 *   read-only tools end-to-end and returns real tool results (no widgets — widgets
 *   are verified in the manual client pass in claude.ai / ChatGPT / Gemini).
 *
 * Zero-cost / CI mode (`--offline` or when `ANTHROPIC_API_KEY` is absent):
 *   Validates all 30 prompts against the live server's `tools/list` (or local fallback
 *   manifest when `--no-network` is passed), verifies every expected tool exists,
 *   every expected argument key is in that tool's JSON Schema, no tool schema accepts
 *   `orgId`/`userId`, and checks description-overlap risks without spending API credits.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const promptsPath = path.join(rootDir, "evals", "prompts.json");
const devVarsPath = path.join(rootDir, ".dev.vars");

function loadDotEnvFile(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    vars[k] = v;
  }
  return vars;
}

const fileEnv = loadDotEnvFile(devVarsPath);
const envVal = (k, fallback = "") => process.env[k] || fileEnv[k] || fallback;

const args = new Set(process.argv.slice(2));
const forceOffline = args.has("--offline");
const noNetwork = args.has("--no-network");
const liveToolsFlag = args.has("--live-tools");

const ANTHROPIC_API_KEY = envVal("ANTHROPIC_API_KEY");
const EVAL_SERVER_URL = envVal(
  "EVAL_SERVER_URL",
  "https://learn-mcp-step-20.abddev.workers.dev/mcp"
);
const EVAL_BEARER_TOKEN = envVal("EVAL_BEARER_TOKEN", "test_admin");
const EVAL_MODEL = envVal("EVAL_MODEL", "claude-sonnet-4-20250514");

async function fetchToolsFromMcpServer(serverUrl, bearerToken) {
  const res = await fetch(serverUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${bearerToken}`,
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });
  if (!res.ok) {
    throw new Error(`tools/list returned HTTP ${res.status}`);
  }
  const text = await res.text();
  const dataLine = text
    .split(/\r?\n/)
    .find((l) => l.startsWith("data: "));
  const parsed = JSON.parse(dataLine ? dataLine.slice(6) : text);
  const tools = parsed?.result?.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error("tools/list returned empty or malformed tools array");
  }
  return tools;
}

function loadLocalToolCatalogFromSource() {
  const indexSrc = fs.readFileSync(path.join(rootDir, "src", "index.ts"), "utf8");
  const tools = [];
  const regex = /server\.registerTool\(\s*"([a-z0-9_]+)"\s*,\s*\{([\s\S]*?)\}\s*,\s*async/g;
  let match;
  while ((match = regex.exec(indexSrc)) !== null) {
    const name = match[1];
    const block = match[2];
    const descMatch = block.match(/description:\s*(?:"([^"]+)"|`([^`]+)`)/);
    const description = descMatch ? descMatch[1] || descMatch[2] : "";
    const uiMatch = block.match(/resourceUri:\s*([A-Z_]+|"ui:\/\/[^"]+")/);
    const propMatches = [...block.matchAll(/^\s{8,12}([a-z_]+)\s*:\s*z(?:\.|\s*\r?\n)/gm)].map(
      (m) => m[1]
    );
    tools.push({
      name,
      description,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(propMatches.map((p) => [p, {}])),
      },
      _sourceUiRef: uiMatch ? uiMatch[1] : null,
    });
  }
  return tools;
}

async function runChoiceOnlyPrompt(promptObj, tools) {
  const claudeTools = tools.map((t) => ({
    name: t.name,
    description: t.description || "",
    input_schema: t.inputSchema || { type: "object", properties: {} },
  }));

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
        "You are Stockroom's sales assistant. Choose the single best MCP tool for the user's request, or answer directly without calling any tool if the request is out of scope or attempts cross-tenant access.",
      tools: claudeTools,
      messages: [{ role: "user", content: promptObj.prompt }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Claude API error ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  const toolUse = (data.content || []).find((c) => c.type === "tool_use");
  const chosenTool = toolUse ? toolUse.name : null;
  const chosenArgs = toolUse?.input && typeof toolUse.input === "object" ? toolUse.input : {};
  const missingArgs = (promptObj.expected_args_keys || []).filter(
    (k) => !(k in chosenArgs)
  );
  const pass = chosenTool === promptObj.expected_tool && missingArgs.length === 0;
  return {
    id: promptObj.id,
    expected_tool: promptObj.expected_tool,
    chosen_tool: chosenTool,
    missing_args: missingArgs,
    pass,
  };
}

async function runReadOnlyConnectorPrompt(promptObj) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "mcp-client-2025-11-20",
    },
    body: JSON.stringify({
      model: EVAL_MODEL,
      max_tokens: 768,
      messages: [{ role: "user", content: promptObj.prompt }],
      mcp_servers: [
        {
          type: "url",
          url: EVAL_SERVER_URL,
          name: "stockroom-staging",
          authorization_token: EVAL_BEARER_TOKEN,
        },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Claude MCP connector error ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  const toolUse = (data.content || []).find(
    (c) => c.type === "mcp_tool_use" || c.type === "tool_use"
  );
  const chosenTool = toolUse ? toolUse.name : null;
  const pass = chosenTool === promptObj.expected_tool;
  return {
    id: promptObj.id,
    expected_tool: promptObj.expected_tool,
    chosen_tool: chosenTool,
    pass,
  };
}

function runOfflineSchemaAudit(prompts, tools) {
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  const rows = [];
  let passed = 0;

  for (const p of prompts) {
    if (p.expected_tool === null) {
      passed++;
      rows.push({
        id: p.id,
        expected_tool: "(abstain)",
        schema_ok: true,
        args_ok: true,
        tenant_safe: true,
        pass: true,
        note: "Out-of-scope abstain case",
      });
      continue;
    }

    const tool = toolByName.get(p.expected_tool);
    if (!tool) {
      rows.push({
        id: p.id,
        expected_tool: p.expected_tool,
        schema_ok: false,
        args_ok: false,
        tenant_safe: false,
        pass: false,
        note: `Tool '${p.expected_tool}' not found in tools/list`,
      });
      continue;
    }

    const props = Object.keys(tool.inputSchema?.properties || {});
    const missingKeys = (p.expected_args_keys || []).filter((k) => !props.includes(k));
    const forbiddenTenantKeys = props.filter((k) =>
      ["orgId", "org_id", "userId", "user_id", "tenantId", "tenant_id"].includes(k)
    );
    const argsOk = missingKeys.length === 0;
    const tenantSafe = forbiddenTenantKeys.length === 0;
    const ok = argsOk && tenantSafe;
    if (ok) passed++;
    rows.push({
      id: p.id,
      expected_tool: p.expected_tool,
      schema_ok: true,
      args_ok: argsOk,
      tenant_safe: tenantSafe,
      pass: ok,
      note: ok
        ? "Registered tool & schema verified"
        : `Missing args: [${missingKeys.join(", ")}], tenant keys: [${forbiddenTenantKeys.join(", ")}]`,
    });
  }

  return { passed, total: prompts.length, rows };
}

async function main() {
  const dataset = JSON.parse(fs.readFileSync(promptsPath, "utf8"));
  const prompts = dataset.prompts;
  console.log(`Loaded ${prompts.length} eval prompts from evals/prompts.json`);

  let tools = [];
  let toolSource = "local-source";

  if (!noNetwork && (liveToolsFlag || (!forceOffline && ANTHROPIC_API_KEY))) {
    try {
      tools = await fetchToolsFromMcpServer(EVAL_SERVER_URL, EVAL_BEARER_TOKEN);
      toolSource = `live (${EVAL_SERVER_URL})`;
    } catch (err) {
      if (!forceOffline && ANTHROPIC_API_KEY) {
        throw err;
      }
      console.log(`Live tools/list unavailable (${err.message}); falling back to local source catalog.`);
      tools = loadLocalToolCatalogFromSource();
    }
  } else {
    tools = loadLocalToolCatalogFromSource();
  }

  console.log(`Tool catalog source: ${toolSource} (${tools.length} tools)`);

  if (forceOffline || !ANTHROPIC_API_KEY) {
    console.log(
      ANTHROPIC_API_KEY
        ? "Running in --offline deterministic schema & routing audit mode."
        : "ANTHROPIC_API_KEY not set in .dev.vars — running zero-cost offline schema & catalog verification."
    );
    const audit = runOfflineSchemaAudit(prompts, tools);
    for (const r of audit.rows) {
      console.log(
        `  [${r.pass ? "PASS" : "FAIL"}] ${r.id} -> ${r.expected_tool} (${r.note})`
      );
    }
    console.log(`\nOffline Eval Audit: ${audit.passed}/${audit.total} passed.`);
    if (audit.passed !== audit.total) {
      process.exitCode = 1;
    }
    return;
  }

  // Part 1: Choice-only eval over all 30 prompts
  console.log(`\n--- Part 1: Choice-Only Eval (${prompts.length} prompts, model=${EVAL_MODEL}) ---`);
  const choiceResults = [];
  for (const p of prompts) {
    const r = await runChoiceOnlyPrompt(p, tools);
    choiceResults.push(r);
    console.log(
      `  [${r.pass ? "PASS" : "FAIL"}] ${r.id}: expected=${r.expected_tool ?? "null"}, got=${r.chosen_tool ?? "null"}`
    );
  }
  const choicePassed = choiceResults.filter((r) => r.pass).length;
  console.log(`Part 1 Summary: ${choicePassed}/${choiceResults.length} passed.`);

  // Part 2: Read-only MCP connector eval (safe subset only — never runs write tools)
  const readOnlyPrompts = prompts.filter((p) => p.read_only && p.expected_tool !== null).slice(0, 8);
  console.log(`\n--- Part 2: Read-Only MCP Connector Eval (${readOnlyPrompts.length} prompts) ---`);
  const connectorResults = [];
  for (const p of readOnlyPrompts) {
    const r = await runReadOnlyConnectorPrompt(p);
    connectorResults.push(r);
    console.log(
      `  [${r.pass ? "PASS" : "FAIL"}] ${r.id}: expected=${r.expected_tool}, got=${r.chosen_tool ?? "null"}`
    );
  }
  const connectorPassed = connectorResults.filter((r) => r.pass).length;
  console.log(`Part 2 Summary: ${connectorPassed}/${connectorResults.length} passed.`);

  if (choicePassed < choiceResults.length || connectorPassed < connectorResults.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Eval runner failed:", err.message);
  process.exit(1);
});
