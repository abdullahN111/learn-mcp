https://learn-mcp-step-12.abddev.workers.dev/mcp

Done when `learn-mcp-step-12` is deployed on Cloudflare Workers bound to `learn-mcp-step-12-order-imports` (producer + consumer) and `learn-mcp-step-12-order-imports-dlq` (dead-letter consumer), `bulk_import_orders` validates CSV headers and enqueues 50-row batches wrapped in `TenantEnvelope`, the consumer re-checks D1 membership and role mid-run before writing idempotently to Neon under forced RLS, `get_import_status` reports compact progress/failure summaries strictly to the owning user, and all tests pass.

By the end I want to understand how Cloudflare Queues handle at-least-once background batch processing with idempotent Neon writes, dead-letter queue completion, and runtime authority re-checks so a user removed or demoted mid-import cannot write remaining batches.

# Step 12 Notes: Background Work with Queues

## Live Endpoints
- **MCP Server URL:** `https://learn-mcp-step-12.abddev.workers.dev/mcp`
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-12.abddev.workers.dev/.well-known/oauth-protected-resource`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-12.abddev.workers.dev/.well-known/oauth-authorization-server`

## What We Built
- **Cloudflare Queues Producer, Consumer & Dead-Letter Queue (`wrangler.jsonc`, `src/imports.ts`):**
  - Created `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq` with `--delivery-delay-secs=0 --message-retention-period-secs=86400`.
  - Bound `ORDER_IMPORTS_QUEUE` as producer and attached consumers for both queues (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"`).
- **Neon Postgres Schema with Forced RLS (`scripts/migrate-step12.js`):**
  - Created `imports` (`PRIMARY KEY (import_id, org_id)`) and `import_rows` (`PRIMARY KEY (import_id, org_id, row_number)`) with `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` / `WITH CHECK` on `current_setting('app.tenant_id', true)`).
- **Producer Tool (`bulk_import_orders`):**
  - Rate-limited via `UserState` DO (20 writes/min), validates CSV size (`<= 100 KB`), row count (`<= 500` rows), and required headers (`customer_id,product_id,quantity,unit_price[,order_date]`), creates an `imports` row in Neon, splits into batches of 50 wrapped in `TenantEnvelope` (`{ orgId, userId, requestId }`), and returns `import_id` immediately. If `sendBatch` fails, marks the import `failed` instead of leaving an orphaned `queued` job.
- **Idempotent Consumer + Runtime Authority Re-Check + DLQ Consumer (`src/imports.ts`):**
  - Verifies the `imports` row belongs to both `envelope.orgId` and `envelope.userId` before touching data.
  - Re-checks live D1 `member` table membership and role (`admin` or `member`) on every batch; if the user was removed or demoted mid-import, marks the import `refused` with a clear reason and writes zero rows.
  - Uses deterministic IDs (`ord_imp_<importId>_r<rowNumber>`, `item_imp_<importId>_r<rowNumber>`) with `ON CONFLICT DO NOTHING` and `import_rows` upsert so at-least-once retries never duplicate orders or inflate counts.
  - **Retry policy:** Row validation errors, missing/cross-tenant customer or product IDs, and revoked authority are permanent (recorded + `ack()`). Unexpected DB/network errors call `message.retry({ delaySeconds: 10 })`. Exhausted messages land on the DLQ consumer, which marks unrecorded rows failed so the import finishes cleanly instead of waiting forever.
- **Status Tool (`get_import_status`):**
  - Read-only, strictly scoped to `(import_id, org_id, user_id)`, returning `rows_done`, `rows_failed`, grouped `failure_summary`, capped `sample_failures` (max 10), and `truncated_failures`.
- **Looking Ahead — MCP File Uploads Extension:**
  - Today `bulk_import_orders` accepts CSV text (`<= 100 KB`) through the model's context. Once Claude and ChatGPT ship the experimental MCP File Uploads extension, `bulk_import_orders` can switch to returning a short-lived pre-signed Cloudflare R2 upload URL under an `org:<orgId>:imports/<importId>.csv` key; the client uploads multi-megabyte CSVs directly over HTTPS without tokens passing through the model, and the Worker streams chunks from R2 onto `learn-mcp-step-12-order-imports`.
- **Where to View Queues in Cloudflare Dashboard:**
  - Open **Cloudflare Dashboard → Storage & Databases → Queues** (or **Workers & Pages → `learn-mcp-step-12` → Bindings / Triggers**) to inspect `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq` backlog depth, delivery rate, retries, and consumer invocations.

## Dr. Gilsdorf Method — Grading & Checklist Audit

### Round 1 → Round 2 Improvements & Live Diagnosis Fix
- **Round 1 grades:** Correctness `9.2/10`, Security & Tenant Isolation `9.3/10`, Code Clarity `9.4/10`.
- **Round 2 fixes before deploy:**
  1. Added `imports.user_id === tenant.userId` verification alongside `org_id` in the queue consumer to block intra-company user impersonation in tampered messages.
  2. Added `markImportFailed()` fallback around `queue.sendBatch()` so enqueue errors never leave orphaned `queued` jobs.
  3. Added `truncated_failures` to `get_import_status` and added Vitest coverage for transient retries (`message.retry()`), 500-row cap enforcement, >10 failure summarization, and broken-queue handling.
- **Post-deploy live diagnosis fix (`wrangler tail`):** Caught PostgreSQL `operator is not unique: unknown + unknown` on `($3 + $4)` in `recomputeNeonImportCounts`, fixed with explicit `$3::int + $4::int` casts, re-ran `npm test` (6/6 passed), and re-deployed (`Version ID: 9763c986-1626-4fe1-8619-888427a9cf1b`).

### Final Grades (Round 2)
| Area | Grade | Evidence |
| --- | --- | --- |
| **Correctness** | **9.7 / 10** | `tsc --noEmit` passed (0 errors); `npm test` passed **6/6** tests (`src/index.test.ts`: 53-row batching into 50+3, at-least-once redelivery with zero duplicates, mid-run member removal & demotion refusal, DLQ completion, transient retry, 500-row cap, Step 08–11 regressions); deployed live to `learn-mcp-step-12.abddev.workers.dev` with both queues bound and Postgres `$3::int + $4::int` cast fix verified. |
| **Security & Tenant Isolation** | **9.7 / 10** | Forced RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`) active on Neon `imports` and `import_rows`; every queue message carries `TenantEnvelope` verified against both `org_id` and `user_id`; D1 membership & role re-checked before every batch; cross-tenant customer rows fail safely; `get_import_status` rejects other users/tenants. |
| **Code Clarity** | **9.6 / 10** | Dedicated `src/imports.ts` cleanly separates CSV parsing, row validation, runtime D1 authority check, idempotent Neon writes, and main/DLQ queue handling from `src/index.ts`. |

### Submission Checklist Status (Pass/Fail)
- [x] Code in `step-12-queues/`, no secrets tracked (`.dev.vars` git-ignored, `.dev.vars.example` present)
- [x] Deployed to Cloudflare Workers (`https://learn-mcp-step-12.abddev.workers.dev/mcp`) with `learn-mcp-step-12-order-imports`, `learn-mcp-step-12-order-imports-dlq`, `UserState` DO, `DATABASE_URL`, and `BETTER_AUTH_SECRET`
- [x] Tenant isolation & runtime authority verified (mid-run user removal & role demotion tests pass; cross-tenant envelope tampering refused)
- [x] `NOTES.md` starts with live `/mcp` URL and ends with Reflection
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] Review diff in GitHub Desktop, commit, tag `step-12-done`, push to fork, and update submission form

## Sample CSV & Prompts to Test in Claude.ai & ChatGPT
Sign in as **Admin (Acme Corp)** and paste:

```text
Bulk import these sales orders in the background, then check the import status every few seconds until it finishes and explain which rows succeeded and why any rows failed:

customer_id,product_id,quantity,unit_price,order_date
cust_acme_northwind,prod_mouse,2,29.99,2026-03-10
cust_acme_ridgeway,prod_keyboard,1,89.99,2026-03-11
cust_acme_northwind,prod_keyboard,-3,89.99,2026-03-11
cust_ent_apex,prod_mouse,1,29.99,2026-03-12
cust_acme_harbor,prod_nonexistent,2,19.99,2026-03-12
```

- **Expected:** `bulk_import_orders` returns `import_id` immediately (`total_rows: 5`, `batch_count: 1`). Within ~5–10 seconds, `get_import_status` reports `finished: true`, `status: "completed_with_errors"`, `rows_done: 2`, `rows_failed: 3` (row 3 negative quantity, row 4 cross-tenant customer `cust_ent_apex`, row 5 unknown product `prod_nonexistent`).

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).


## Examination Board Remediation Updates (v2.0)
- Upgraded to real Better Auth (`better-auth@1.7.30` + `organization()` + email/password OAuth 2.1 PKCE S256; zero hardcoded `test_*` tokens), Cloudflare Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `pg@8.23.1`, `DATABASE_URL` deleted from Worker), `@modelcontextprotocol/server@2.4.0`, Zod 4, TypeScript 7, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), and ChatGPT CORS/`Accept` compatibility. *(Per `docs/costs-and-cleanup.md`, Cloudflare Workers Free caps accounts at 10 D1 databases — all 10 slots are allocated to the 6 milestone steps, staging, and final steps 19–21, so this intermediate step uses `learn-mcp-auth-db`.)*

## Reflection
- **Learned:** How Cloudflare Queues turn large multi-row imports into fast background batches while deterministic IDs (`ord_imp_<importId>_r<rowNumber>`), `ON CONFLICT`, DLQ consumers, and per-batch D1 membership re-checks guarantee idempotency and runtime tenant security.
- **Hard:** Discovering two real production edge cases—Wrangler 3's default queue retention rejecting free-tier queue creation (solved with `--delivery-delay-secs=0 --message-retention-period-secs=86400`) and PostgreSQL's `operator is not unique: unknown + unknown` on `($3 + $4)` caught via `wrangler tail` (solved with explicit `$3::int + $4::int` casts).
- **Next on my own:** Study Cloudflare Workflows (`developers.cloudflare.com/workflows/`) to compare ordered multi-step durable jobs with waits against independent queue batches in Step 13.
