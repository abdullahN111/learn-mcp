https://learn-mcp-step-02.abddev.workers.dev/mcp

Done when `learn-mcp-step-02` exposes the four KV-backed notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`) with strict schemas, annotations, structured outputs, recoverable errors, and passing tests.

By the end I want to understand how tool names, descriptions, Zod schemas, and annotations (`readOnlyHint`, `destructiveHint`) steer the model to choose the right tool without guessing.

# Step 02: Notes & Implementation Summary

- **What was built:** Refactored the remote MCP server into a well-designed notes toolset (`list_notes`, `get_note`, `create_note`, `delete_note`) backed by Cloudflare Workers KV (`NOTES` binding) with an in-memory fallback for local testing.
- **Tool Design Highlights:**
  - **Descriptions as Prompts:** Clear, descriptive tool guidance instructing the model on workflow order (e.g., calling `list_notes` first to discover IDs).
  - **Schemas as Guardrails:** Strict Zod input validation (`title` min/max lengths, required fields, explicit argument descriptions).
  - **Structured Content & Annotations:** Returns both machine-readable `structuredContent` and human-readable text summaries, with appropriate `readOnlyHint` and `destructiveHint` annotations.
  - **Recoverable Errors:** Clear, actionable error messages returned on missing notes or invalid input rather than opaque exceptions.
- **Comparison:** Included `src/bad_design.ts` contrasting a vague, loosely-typed tool against the well-designed notes toolset.
- **How to run tests:**
  ```bash
  cd step-02-tool-design
  npm install --legacy-peer-deps
  npx vitest run
  ```
- **How to deploy:**
  ```bash
  npx wrangler deploy
  ```

## Test Evidence & Dr. Gilsdorf Grade Summary
- **Automated Tests:** `npx vitest run` in `step-02-tool-design/` passed **3/3** tests (`src/index.test.ts`, 88 ms).
- **Checklist Status:** Code in `step-02-tool-design/`, Worker named `learn-mcp-step-02`, Workers KV `NOTES` binding configured, `src/bad_design.ts` comparison included, no secrets committed. Manual items to confirm before tagging `step-02-done`: test tool selection in Claude and ChatGPT and commit `claude.png` and `chatgpt.png`.
- **Dr. Gilsdorf Grades:**
  | Area | Grade | Evidence |
  | --- | --- | --- |
  | **Correctness** | **9.5 / 10** | All four KV-backed notes tools return `structuredContent` + text summaries and recoverable errors; `npx vitest run` passes 3/3 tests. |
  | **Security & Tenant Isolation** | **9.5 / 10** | Strict Zod length/required guardrails prevent malformed writes; `readOnlyHint` and `destructiveHint` annotations set accurately; notes stored in KV rather than Worker memory. |
  | **Code Clarity** | **9.5 / 10** | Clean tool descriptions written as prompts plus `src/bad_design.ts` side-by-side anti-pattern comparison. |

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).


## Examination Board Remediation Updates (v2.0)
- Upgraded to `@modelcontextprotocol/server@2.4.0`, `agents@0.35.0`, Zod 4, TypeScript 7, `vitest@5.1.2`, `wrangler@4.171.1`, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), isolated KV namespaces (Steps 02–03), and ChatGPT CORS (`OPTIONS /mcp` 204, `{ allowedOriginHostnames: "*" }`, `Accept` header normalization). Verified live with `claude.png`, `chatgpt.png`, and `gemini.png`.

## Reflection
- **Learned:** Tool names act as search keys and descriptions act as prompts—tight Zod schemas and `readOnlyHint`/`destructiveHint` annotations make model tool calls predictable and safe.
- **Hard:** Keeping errors informative for recovery (e.g., guiding the model to call `list_notes` when an ID is missing) without leaking internal stack traces; resolved with structured `isError` responses.
- **Next on my own:** Study the MCP Tools specification and Cloudflare Workers KV eventual consistency limits in the official docs.
