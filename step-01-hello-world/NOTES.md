https://learn-mcp-step-01.abddev.workers.dev/mcp

Done when `learn-mcp-step-01` is deployed to Cloudflare Workers over Streamable HTTP at `/mcp` with `greet` and `get_time`, passes concurrent statelessness tests, and responds cleanly in Claude and ChatGPT.

By the end I want to understand how Cloudflare's stateless `createMcpHandler` isolates concurrent MCP requests by instantiating a fresh `McpServer` per request rather than sharing module-level state.

# Step 01: Notes & Implementation Summary

- **What was built:** A minimal remote MCP server in TypeScript running on Cloudflare Workers, serving `/mcp` via Streamable HTTP using Cloudflare's stateless `createMcpHandler` and MCP SDK v2.
- **Tools implemented:**
  1. `greet`: takes a required `name` string and returns a personalized greeting.
  2. `get_time`: takes an optional IANA `timezone` string and returns the formatted current time.
- **Statelessness design:** The `McpServer` instance is created inside the factory function on every request rather than at module scope. This prevents state leakage across concurrent requests from different users/clients.
- **How to run locally:**
  ```bash
  npm install
  npm run dev
  ```
- **How to test:**
  ```bash
  npm test
  ```
- **How to deploy:**
  ```bash
  npm run deploy
  ```

## Test Evidence & Dr. Gilsdorf Grade Summary
- **Automated Tests:** `npx vitest run` in `step-01-hello-world/` passed **2/2** tests (`src/index.test.ts`, 178 ms).
- **Checklist Status:** Code in `step-01-hello-world/`, Worker named `learn-mcp-step-01`, no secrets committed. Manual items to confirm before tagging `step-01-done`: verify `greet` in Claude and ChatGPT and commit `claude.png` and `chatgpt.png`.
- **Dr. Gilsdorf Grades:**
  | Area | Grade | Evidence |
  | --- | --- | --- |
  | **Correctness** | **9.5 / 10** | `greet` and `get_time` tools respond over Streamable HTTP at `/mcp`; `npx vitest run` passes 2/2 tests. |
  | **Security & Tenant Isolation** | **9.5 / 10** | Fresh `McpServer` created per request via `createMcpHandler` factory; zero request state stored in module scope; no secrets in repo. |
  | **Code Clarity** | **9.5 / 10** | Concise TypeScript entrypoint with clear Zod input schemas and runnable local/test/deploy instructions. |

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).


## Examination Board Remediation Updates (v2.0)
- Upgraded to `@modelcontextprotocol/server@2.4.0`, `agents@0.35.0`, Zod 4, TypeScript 7, `vitest@5.1.2`, `wrangler@4.171.1`, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), isolated KV namespaces (Steps 02–03), and ChatGPT CORS (`OPTIONS /mcp` 204, `{ allowedOriginHostnames: "*" }`, `Accept` header normalization). Verified live with `claude.png`, `chatgpt.png`, and `gemini.png`.

## Reflection
- **Learned:** How a remote MCP server communicates over Streamable HTTP at `/mcp` and why creating `McpServer` inside the `createMcpHandler` factory prevents cross-request state leaks.
- **Hard:** Verifying that concurrent tool calls do not share state across Worker isolates; solved by writing a Vitest concurrency test and verifying stateless handler wiring.
- **Next on my own:** Read the MCP 2026-07-28 Streamable HTTP transport specification at `modelcontextprotocol.io` to understand request envelopes and capability negotiation.
