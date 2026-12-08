Live `/mcp` URL: https://learn-mcp-step-13.abddev.workers.dev/mcp

**Done when:** `learn-mcp-step-13` runs the `generate_sales_report` Cloudflare Workflow (`GenerateSalesReportWorkflow`) inside the same Worker that serves `/mcp`, reads a year of company orders from Neon in pages, saves summaries to a forced-RLS `reports` table, waits for a company admin's approval via `step.waitForEvent`, re-checks D1 authority for both the approver and the run's starter right before publishing, passes all Vitest + cross-tenant + authority-demotion tests, and runs live on Cloudflare.

**By the end I want to understand:** how Cloudflare Workflows makes multi-stage, human-approval jobs durable across crashes and zero-CPU waits, why every `step.do` must be idempotent, and how runtime authority re-checks prevent a demoted approver or removed user from publishing a report after a long wait.

## Architecture & Resources

- **Worker:** `learn-mcp-step-13` (`https://learn-mcp-step-13.abddev.workers.dev/mcp`, Version ID `b52c3b2c-926c-42e2-85b9-4423376b9c24`)
- **Cloudflare Workflow:** `learn-mcp-step-13-generate-sales-report` bound as `SALES_REPORT_WORKFLOW` → `GenerateSalesReportWorkflow` (`src/workflow.ts`, extending `WorkflowEntrypoint` from `"cloudflare:workers"`)
- **Isolated Step 13 Queues:** `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` (does not share Step 12's queues)
- **Auth D1 Database:** `learn-mcp-auth-db` (`554acbd9-0dff-4317-be00-395e2b84f89f`)
- **Durable Object:** `UserState` (`USER_STATE`) for per-user draft orders and 20 writes/min rate limits
- **Neon Table (`scripts/migrate-step13.js`):** `reports` keyed by `(report_id, org_id)` with `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped by `current_setting('app.tenant_id', true)`
- **Step 13 MCP Tools:** `start_sales_report`, `get_report_status`, `approve_report` (preserving all 14 Step 08–12 tools, widgets, skills, DO drafts, and Queues imports; 17 tools total)

## Named Workflow Steps & Idempotency

| Step Name | Purpose | Why It Is Safe to Retry (Idempotent) |
| --- | --- | --- |
| `verify-starter-authority` | Re-checks in D1 that the starter is still an `admin` or `member` of `orgId`. | Read-only D1 check plus primary-key `UPDATE reports WHERE report_id = $1 AND org_id = $2`. |
| `read-orders-page-<N>` | Reads a 100-row page of the year's orders under `set_config('app.tenant_id', orgId, true)` with exponential backoff retries (`limit: 3`). | Pure read-only SQL with deterministic `ORDER BY o.order_date, o.order_id, oi.item_id`; completed pages are cached by Workflows. |
| `pace-after-page-<N>` (`step.sleep`) | Pauses 1 second between pages on large multi-page reports (>100 rows). | Zero-CPU durable sleep checkpointed by Workflows. |
| `compute-sales-summaries` | Computes `by_month`, `by_product`, `by_customer`, `total_orders`, and `total_revenue` using deterministic `event.timestamp`. | Pure deterministic aggregation over cached page results plus idempotent status update. |
| `save-draft-report` | Persists the draft summary into Neon `reports` and moves status to `awaiting_approval`. | Primary-key `UPDATE` on `(report_id, org_id)` writes identical JSON and totals on retry without duplicate rows. |
| `wait-for-manager-approval` (`step.waitForEvent`) | Hibernates with zero CPU until a `report-approval` event arrives or the 24-hour timeout expires. | On timeout, `mark-approval-timed-out` idempotently marks the report `timed_out` without publishing. |
| `verify-and-publish-report` | Re-checks in D1 that the approver is STILL `admin` and the starter is STILL a member of `orgId`; rejects cross-tenant events; publishes or marks `refused`. | Uses `COALESCE(published_at, NOW())` on primary key `(report_id, org_id)` so retries never drift or double-publish. |

## Verification & Test Evidence

- **Typecheck (`npm run typecheck`):** `tsc --noEmit` exited with code `0` (0 errors).
- **Unit & Security Tests (`npm test`):** `vitest run` — **1 test file passed, 6/6 tests passed** (`src/index.test.ts`):
  1. Multi-page (105 orders → 2 pages + `step.sleep` pacing) report generation, summary accuracy, non-admin approval refusal, and admin approval publish.
  2. Cross-tenant isolation: `org_enterprise` is refused by both `get_report_status` and `approve_report` on `org_acme`'s run; direct cross-tenant event tampering is also refused inside `verify-and-publish-report`.
  3. **Runtime authority (approver demotion):** demoting `user_alice` from `admin` to `member` in D1 strictly *between* `approve_report` succeeding and `verify-and-publish-report` running refuses publication (`status: "refused"`, `published_at: null`).
  4. **Runtime authority (starter removal):** removing `user_bob` from D1 while the run waits for approval causes `verify-and-publish-report` to refuse publication even when an admin approves.
  5. Durable retry & resilience: injected failures in `read-orders-page-0` and `save-draft-report` retry automatically (`stepAttempts === 2`) without re-running completed earlier steps (`verify-starter-authority` ran once); approval timeout transitions to `timed_out`; admin rejection transitions to `refused`; `workflow.create` failure marks `failed` instead of leaving orphaned `queued` rows; permanently `errored` Workflow surfaces `status: "failed"` and `finished: true`.
  6. Regression check: all 17 tools, isolated Step 13 Queues (`learn-mcp-step-13-order-imports`), Durable Objects, Skills over MCP (`cacheScope: "private"`), and MCP Apps UI resources intact.
- **Live Cloudflare End-to-End Verification (`https://learn-mcp-step-13.abddev.workers.dev/mcp`):**
  - `tools/list`: returned 17 tools including `start_sales_report`, `get_report_status`, `approve_report`.
  - `start_sales_report({ year: 2026 })` (`org_acme` / `user_alice`): started real Cloudflare Workflow `rpt_2026_1796415552026_l08sxp` (`queued` → `reading_orders` → `computing_summaries` → `awaiting_approval`, 16 real Neon orders, `$4,274.42` total revenue).
  - Cross-tenant `get_report_status` & `approve_report` from `org_enterprise`: both returned `isError: true` (`Report 'rpt_2026_1796415552026_l08sxp' was not found for your company.`).
  - Admin `approve_report`: resumed the waiting Workflow, passed live D1 authority re-check, and completed (`status: "published"`, `workflow_status: "complete"`, `approved_by: "user_alice"`, `published_at: "2026-12-04T20:19:39.894Z"`).

## Dr. Gilsdorf Grading Rounds

| Round | Correctness | Security & Tenant Isolation | Code Clarity | Key Changes Made |
| --- | --- | --- | --- | --- |
| Round 1 | 9.1 / 10 | 9.3 / 10 | 9.3 / 10 | Initial implementation passed 6/6 tests; identified 4 gaps: authority checks should fail closed if `DATABASE_URL` is set without `DB`; `get_report_status` should map `workflow_status === "errored"` to `finished: true` / `status: "failed"`; add explicit `truncated` flag when `MAX_REPORT_PAGES` is reached; add `step.sleep` pacing on multi-page reads and explicit retries on `compute-sales-summaries`. |
| Round 2 | **9.7 / 10** | **9.7 / 10** | **9.6 / 10** | Applied all 4 fixes in `src/workflow.ts` and `src/index.ts`, added test assertions for `step.sleep` and `errored` Workflow surfacing, re-verified `tsc --noEmit` (0 errors) + 6/6 Vitest, and confirmed live Cloudflare Workflow execution (caught & fixed quoted `.dev.vars` secret upload during live smoke test). |

## Submission Checklist Status

- [x] Code in `step-13-cloudflare-workflows/`, no secrets committed (`.dev.vars.example` only)
- [x] Deployed to Cloudflare Workers (`https://learn-mcp-step-13.abddev.workers.dev/mcp`) with live Workflow verified
- [x] Tenant isolation: every Workflow run carries `TenantEnvelope`, status/approval tools refuse other companies
- [x] Authority at run time: Vitest test demotes approver between approval and publish and verifies report is refused (`published_at: null`)
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] Review diff in GitHub Desktop, commit, tag `step-13-done`, push to fork, and update submission form


## Examination Board Remediation Updates (v2.0)
- Upgraded to real Better Auth (`better-auth@1.7.30` + `organization()` + email/password OAuth 2.1 PKCE S256; zero hardcoded `test_*` tokens), Cloudflare Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `pg@8.23.1`, `DATABASE_URL` deleted from Worker), `@modelcontextprotocol/server@2.4.0`, Zod 4, TypeScript 7, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), and ChatGPT CORS/`Accept` compatibility. *(Per `docs/costs-and-cleanup.md`, Cloudflare Workers Free caps accounts at 10 D1 databases — all 10 slots are allocated to the 6 milestone steps, staging, and final steps 19–21, so this intermediate step uses `learn-mcp-auth-db`.)*

## Reflection

- **Learned:** Cloudflare Workflows runs durable multi-step jobs inside the same Worker that serves `/mcp`, caching every finished `step.do` result and hibernating with zero CPU during `step.waitForEvent`, while Neon stores queryable tenant-scoped report state under forced RLS.
- **Hard:** Two real issues came up: (1) Vitest runs in Node where `"cloudflare:workers"` does not exist, solved cleanly with a minimal `vitest.config.ts` alias to `src/__mocks__/cloudflare-workers.ts` so `WorkflowEntrypoint` stays 100% real for Wrangler; (2) `.dev.vars` wrapped values in double quotes, which caused `Invalid URL string` on the first live smoke test until I stripped surrounding quotes before piping into `wrangler secret put`.
- **Next on my own:** In Step 14, I will expose this exact `GenerateSalesReportWorkflow` through the standard MCP Tasks protocol (`tasks/get`, `tasks/result`, `tasks/cancel`) so clients can track long-running runs natively without custom polling loops.
