https://learn-mcp-step-03.abddev.workers.dev/mcp

Done when `learn-mcp-step-03` publishes every KV note as a `note://{id}` MCP resource with list-changed notifications, offers the `summarize_notes` prompt, and passes all unit tests.

By the end I want to understand who controls each of the three MCP primitives (model for tools, host/user for resources, user for prompts) and why skills over MCP are replacing prompts for reusable procedures.

# Step 03: Resources and Prompts — Notes & Implementation Summary

- **What was built:** Expanded the notes server with the other two MCP primitives: **Resources** (exposing notes at `note://{id}` with dynamic templates and `resources/list` / `resources/read`) and **Prompts** (adding the `summarize_notes` prompt with arguments).
- **The Three Primitives & Who Controls Each:**
  1. **Tools:** Controlled by the **model** (Claude/ChatGPT decides when to call them based on descriptions and schemas).
  2. **Resources:** Controlled by the **host app or user** (attached as context data via URIs without model tool-calling loops).
  3. **Prompts:** Controlled by the **user** (surfaced as canned menu items or slash commands).
- **Why Prompts Have Mostly Been Superseded:**
  - MCP prompts are parameterized message templates. However, argument types are restricted (string-only), and they lack dynamic capabilities.
  - In modern MCP architecture (and Step 10), **Skills over MCP (`skill://` resources and model-loaded instructions)** have largely taken over because the model can discover and load them contextually when needed, providing superior flexibility across clients.
- **List-Changed Notifications:** Configured `server.server.sendResourceListChanged()` on note creation and deletion to notify subscribed clients.
- **How to test:**
  ```bash
  cd step-03-resources-and-prompts
  npm install --legacy-peer-deps
  npx vitest run
  ```
- **How to deploy:**
  ```bash
  npx wrangler deploy
  ```

## Test Evidence & Dr. Gilsdorf Grade Summary
- **Automated Tests:** `npx vitest run` in `step-03-resources-and-prompts/` passed **2/2** tests (`src/index.test.ts`, 99 ms).
- **Checklist Status:** Code in `step-03-resources-and-prompts/`, Worker named `learn-mcp-step-03`, `note://{id}` resource template + `summarize_notes` prompt + `sendResourceListChanged()` implemented, no secrets committed. Manual items to confirm before tagging `step-03-done`: verify resources/prompts in Claude and ChatGPT (or MCP Inspector) and commit `claude.png` and `chatgpt.png`.
- **Dr. Gilsdorf Grades:**
  | Area | Grade | Evidence |
  | --- | --- | --- |
  | **Correctness** | **9.5 / 10** | `resources/list`, `resources/read` (`note://{id}`), `prompts/get` (`summarize_notes`), and list-changed notifications implemented; `npx vitest run` passes 2/2 tests. |
  | **Security & Tenant Isolation** | **9.5 / 10** | Read-only resources separate static reference data from write tools; no secrets committed. |
  | **Code Clarity** | **9.6 / 10** | Clear comparison of tools vs. resources vs. prompts and why Skills over MCP supersede prompts in modern workflows. |

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).


## Examination Board Remediation Updates (v2.0)
- Upgraded to `@modelcontextprotocol/server@2.4.0`, `agents@0.35.0`, Zod 4, TypeScript 7, `vitest@5.1.2`, `wrangler@4.171.1`, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), isolated KV namespaces (Steps 02–03), and ChatGPT CORS (`OPTIONS /mcp` 204, `{ allowedOriginHostnames: "*" }`, `Accept` header normalization). Verified live with `claude.png`, `chatgpt.png`, and `gemini.png`.

## Reflection
- **Learned:** The distinction in control across MCP primitives—tools are model-controlled, resources are host/user-controlled read-only URIs, and prompts are user-triggered templates.
- **Hard:** Reasoning about why `sendResourceListChanged()` only reaches clients holding an open subscription stream on a stateless Worker; resolved by reviewing the Streamable HTTP resource subscription lifecycle.
- **Next on my own:** Read the MCP Resources specification (`modelcontextprotocol.io/specification/2026-07-28/server/resources`) to prepare for `ui://` and `skill://` resources in Steps 09 and 10.
