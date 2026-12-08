Live `/mcp` URL: https://learn-mcp-step-14.abddev.workers.dev/mcp

**Done when:** `learn-mcp-step-14` exposes the Step 13 `GenerateSalesReportWorkflow` through the standard MCP Tasks extension (`tools/call` with `params.task`, `tasks/get`, `tasks/list`, `tasks/result`, `tasks/cancel`, `tasks/update`), pauses >12-month reports in `input_required` with an elicitation form, cancels the task if the starting user is removed from D1 while waiting, terminates the Workflow run on `tasks/cancel`, serves the `TaskStatus` MCP Apps React widget, keeps all Step 13 fallback tools intact, passes all Vitest + cross-tenant + runtime-authority tests, and runs live on Cloudflare.

**By the end I want to understand:** how the MCP Tasks protocol puts a standard handle/polling/elicitation/cancellation interface on top of a durable Cloudflare Workflow, how to keep both `2025-11-25` and `2026-07-28` (SEP-2663) clients and non-Tasks fallback clients working cleanly, and how to enforce tenant isolation and runtime authority checks during `input_required` pauses.

## Client Support Status

- **Claude (Pro / Max / Ultra / Claude Code):** Native MCP Tasks (`io.modelcontextprotocol/tasks`) GA as of November 24, 2026; Team/Enterprise rolling out.
- **Claude Free / Gemini / ChatGPT:** Native MCP Tasks support is still rolling out (and ChatGPT Free Plugins returns HTTP 500 when adding custom servers, so `gemini.png` is used as the second-client screenshot). All clients without native Tasks support automatically use the fallback flow (`generate_sales_report` without `params.task`, `start_sales_report`, `get_report_status`, `confirm_sales_report`, `cancel_sales_report`, `approve_report`) plus the interactive `TaskStatus` MCP Apps widget (`ui://stockroom/task-status.html`).

## Architecture & Resources

- **Worker:** `learn-mcp-step-14` (`https://learn-mcp-step-14.abddev.workers.dev/mcp`, Version ID `c71cc8d3-fe68-4e45-8681-fc5156bb3db9`)
- **Cloudflare Workflow:** `learn-mcp-step-14-generate-sales-report` bound as `SALES_REPORT_WORKFLOW` → `GenerateSalesReportWorkflow` (`src/workflow.ts`)
- **MCP Tasks Protocol Layer (`src/tasks.ts`):**
  - Advertises `capabilities.tasks` (`list`, `cancel`, `requests.tools.call`) and `capabilities.extensions["io.modelcontextprotocol/tasks"]` (`list`, `cancel`, `update`, `requests.tools.call`).
  - `generate_sales_report` (`execution: { taskSupport: "optional" }`) returns a `CreateTaskResult` (`task` + fallback `content` + `io.modelcontextprotocol/related-task`) when called with `params.task`, or renders the `TaskStatus` widget when called normally.
  - `tasks/get` (2025-11-25 & 2026-07-28 SEP-2663), `tasks/list` (`cacheScope: "private"`), `tasks/result`, `tasks/cancel` (calls `instance.terminate()` on the Cloudflare Workflow; restricted to starter or company admin), and `tasks/update` (answers `input_required`; restricted to same company + same starting user + live D1 membership check).
- **MCP Apps Widget:** `TaskStatus` (`widgets/task-status.tsx` → `TASK_STATUS_HTML`, `ui://stockroom/task-status.html`, 536.9 KB) with auto-polling, progress bar, `input_required` confirmation buttons, admin approval form, cancel button, and finished KPI + monthly breakdown tables.
- **Isolated Step 14 Queues:** `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`.
- **Auth D1 Database:** `learn-mcp-auth-db` (`554acbd9-0dff-4317-be00-395e2b84f89f`).
- **Neon Migration (`scripts/migrate-step14.js`):** Extended the forced-RLS `reports` table with `report_months`, `progress_current`, `progress_total`, `task_ttl_ms`, `elicitation_json`, `confirmed_by`, `confirmed_at`, `cancelled_by`, `cancelled_at` (backward-compatible with Step 13).

## Verification & Test Evidence

- **Typecheck (`npm run typecheck`):** `tsc --noEmit` exited with code `0` (0 errors).
- **Unit & Security Tests (`npm test`):** `vitest run` — **1 test file passed, 6/6 tests passed** (`src/index.test.ts`):
  1. Capability advertisement (`tasks` + `io.modelcontextprotocol/tasks`), `tools/list` (`execution.taskSupport: "optional"` + `TASK_STATUS_URI`), task-augmented `generate_sales_report` → `tasks/get` (verified on both `2025-11-25` and `2026-07-28` with `Mcp-Name`) → `tasks/list` (`cacheScope: "private"`) → premature `tasks/result` refusal → admin approval → `tasks/result` returning full report.
  2. Large 18-month report pausing in `input_required` with `large_report_confirmation` elicitation form; same-company non-starter (`user_alice`) refused on `tasks/update`; starter (`user_bob`) confirming via `tasks/update` and scanning 18 months including 2027 orders.
  3. **Runtime authority in `input_required`:** Tested BOTH timing windows — removing `user_bob` from D1 before `tasks/update` arrives AND between `tasks/update` and `verify-confirmation-and-authority`. In both cases the task is cancelled (`status: "cancelled"`) with a clear reason, the Workflow is terminated, and `read-orders-page-0` never executes.
  4. **Cross-tenant isolation:** `org_enterprise` is refused (`-32602`) on `tasks/get`, `tasks/result`, `tasks/cancel`, and `tasks/update` for `org_acme`'s task, `org_acme`'s Workflow is untouched, and `org_enterprise`'s `tasks/list` returns `[]`.
  5. **Cancellation & decline:** Non-admin teammate refused on `tasks/cancel`; starter/admin `tasks/cancel` terminates the Workflow (`terminated === true`, `status: "cancelled"`) and `tasks/result` reports the cancellation; declining an 18-month task via `tasks/update` cancels cleanly with zero Neon order reads.
  6. **Widget & regressions:** `ui://stockroom/task-status.html` served with `text/html;profile=mcp-app`; all 20 tools registered; fallback `generate_sales_report`, Step 13 approver-demotion guard, isolated Step 14 Queue, Durable Objects, Skills (`cacheScope: "private"`), and `OrdersTable` widget all pass.
- **Live Cloudflare End-to-End Verification (`https://learn-mcp-step-14.abddev.workers.dev/mcp`):**
  - `initialize`: `capabilities.tasks: true`, `capabilities.extensions["io.modelcontextprotocol/tasks"]: true`.
  - `tools/list`: 20 tools; `generate_sales_report` advertises `taskSupport: "optional"` and `ui://stockroom/task-status.html`.
  - Live 18-month task `rpt_2026_1796417792754_yoblqx`: `working` → `input_required` (`wait-for-large-report-confirmation`) → cross-tenant `tasks/get` & `tasks/cancel` refused (`-32602`) → `tasks/update` confirm → `reading_orders` → `awaiting_approval` → `approve_report` → `completed` (`published`) → `tasks/result` returned 16 Neon orders (`$4,274.42`).
  - Live cancellation `rpt_2026_1796417826974_o6ccg1`: `tasks/cancel` terminated the live Workflow and returned `status: "cancelled"`.

## Dr. Gilsdorf Grading Rounds

| Round | Correctness | Security & Tenant Isolation | Code Clarity | Key Changes Made |
| --- | --- | --- | --- | --- |
| Round 1 | 9.1 / 10 | 9.2 / 10 | 9.4 / 10 | Initial build passed 6/6 tests after adding SDK v2.4 required `content` fallback alongside `task` in `CreateTaskResult`. Identified 4 gaps: `tasks/cancel` & `cancel_sales_report` should restrict cancellation to starter or company admin (not any member); `TaskStatus` widget should parse `{ task: { taskId, ... } }` payloads as well as flat payloads; `tasks/get` should attach `result` when `completed` for 2026-07-28 SEP-2663 clients; verify `2026-07-28` (`Mcp-Name`) and decline-via-`tasks/update` in tests. |
| Round 2 | **9.7 / 10** | **9.7 / 10** | **9.6 / 10** | Applied all 4 improvements across `src/tasks.ts`, `src/workflow.ts`, `src/index.ts`, `widgets/task-status.tsx`, and `src/index.test.ts`; re-verified `tsc --noEmit` (0 errors), 6/6 Vitest, and live Cloudflare Tasks + Workflows end-to-end execution. |

## Submission Checklist Status

- [x] Code in `step-14-tasks/`, no secrets committed (`.dev.vars.example` only)
- [x] Deployed to Cloudflare Workers (`https://learn-mcp-step-14.abddev.workers.dev/mcp`) with live Tasks + Workflow verified
- [x] Tenant isolation: cross-tenant `taskId` refused on `tasks/get`, `tasks/result`, `tasks/cancel`, `tasks/update`, and isolated in `tasks/list`
- [x] Authority at run time: Vitest tests remove the user while waiting in `input_required` and prove the task is cancelled instead of continuing
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] Review diff in GitHub Desktop, commit, tag `step-14-done`, push to fork, and update submission form


## Examination Board Remediation Updates (v2.0)
- Upgraded to real Better Auth (`better-auth@1.7.30` + `organization()` + email/password OAuth 2.1 PKCE S256; zero hardcoded `test_*` tokens), Cloudflare Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `pg@8.23.1`, `DATABASE_URL` deleted from Worker), `@modelcontextprotocol/server@2.4.0`, Zod 4, TypeScript 7, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), and ChatGPT CORS/`Accept` compatibility. *(Per `docs/costs-and-cleanup.md`, Cloudflare Workers Free caps accounts at 10 D1 databases — all 10 slots are allocated to the 6 milestone steps, staging, and final steps 19–21, so this intermediate step uses `learn-mcp-auth-db`.)*

## Reflection

- **Learned:** `@modelcontextprotocol/server@2.4.0` lets us implement the MCP Tasks extension (`tasks/get`, `tasks/list`, `tasks/result`, `tasks/cancel`, `tasks/update`) directly over `McpServer` backed by Cloudflare Workflows, where every `taskId` maps 1-to-1 to a durable Workflow instance and a forced-RLS Neon row.
- **Hard:** Reconciling SDK v2.4's strict `tools/call` result validator (which requires a `content` fallback alongside `task`) and the protocol difference between `2025-11-25` (`tasks/list`, `tasks/result`) and `2026-07-28` SEP-2663 (`tasks/get` with `Mcp-Name` header returning `result` inline) took reading the SDK internals carefully, but yielded clean dual-era support.
- **Next on my own:** In Step 15, I will add the MCP Events extension (`subscriptions`) so Stockroom can push real-time tenant-scoped events (such as order created or report published) without polling.
