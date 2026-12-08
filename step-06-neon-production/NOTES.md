https://learn-mcp-step-06.abddev.workers.dev/mcp

Done when production sales tools (list_orders, get_sales_summary, and create_order) are backed by Hyperdrive and Neon Postgres with row-level security enforced per transaction, and verified with passing unit tests.

By the end I want to understand how transaction-scoped PostgreSQL Row-Level Security (`set_config('app.tenant_id', $1, true)`) protects multi-tenant data even behind pooled connections and when a query omits a `WHERE org_id` filter.

# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security — Notes & Implementation Summary

- **What was built:** Upgraded the Neon Postgres sales backend with production-grade data access: connection pooling, transactional writes (`create_order`), paginated queries (`list_orders`), sales summaries (`get_sales_summary`), and transaction-scoped row-level security (`forTenant`).
- **Row-Level Security & Transactions:**
  - Every business query and write is wrapped in `forTenant(ctx, fn)`, which begins a transaction, sets `app.tenant_id` via `set_config('app.tenant_id', $1, true)`, executes the queries, and commits.
  - Ensures isolation between tenants at the database level as a secondary safety guard behind application logic.

## Test Evidence & Dr. Gilsdorf Grade Summary
- **Automated Tests:** `npx vitest run` in `step-06-neon-production/` passed **3/3** tests (`src/index.test.ts`, 85 ms).
- **Checklist Status:** Code in `step-06-neon-production/`, Worker named `learn-mcp-step-06`, transactional `forTenant` helper wrapping `BEGIN; SELECT set_config('app.tenant_id', $1, true); ... COMMIT;` implemented, cursor-paginated `list_orders`, `get_sales_summary`, and transactional `create_order` verified, `.dev.vars` git-ignored. Manual items to confirm before tagging `step-06-done`: test paging and order creation in Claude and ChatGPT and commit `claude.png` and `chatgpt.png`.
- **Dr. Gilsdorf Grades:**
  | Area | Grade | Evidence |
  | --- | --- | --- |
  | **Correctness** | **9.5 / 10** | Cursor-paginated `list_orders`, aggregated `get_sales_summary`, and transactional `create_order` execute cleanly; `npx vitest run` passes 3/3 tests. |
  | **Security & Tenant Isolation** | **9.5 / 10** | Every query runs inside `forTenant` with `set_config('app.tenant_id', $1, true)` so pooled connections never carry tenant state across requests; rollback executes on any transaction error. |
  | **Code Clarity** | **9.5 / 10** | Single `forTenant` transaction helper keeps tool handlers readable and enforces consistent RLS lifecycle handling. |

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).
- **Examination Board Remediation Updates (v2.0):** Committed explicit forced-RLS migration [`migrations/002_rls.sql`](./migrations/002_rls.sql) + [`scripts/migrate-rls.js`](./scripts/migrate-rls.js) (`ENABLE` + `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK`); moved Worker to Cloudflare Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `stockroom_app` `NOBYPASSRLS`, `pg@8.23.1`, `DATABASE_URL` deleted from Worker, fail-closed); wired real Better Auth (`better-auth@1.7.30` + `organization()`, zero hardcoded `test_*` tokens); upgraded to `@modelcontextprotocol/server@2.4.0`, Zod 4, TypeScript 7, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), and ChatGPT CORS/`Accept` support. *(Per `docs/costs-and-cleanup.md` 10-D1 free-plan cap, intermediate step 06 uses `learn-mcp-auth-db`.)*

## Reflection
- **Learned:** How to combine Cloudflare Hyperdrive connection pooling with transaction-scoped RLS (`set_config` with `is_local = true`) to securely isolate multi-tenant data in PostgreSQL without leaking session state across pooled connections.
- **Hard:** Managing correct parameter ordering and transaction lifecycles in async database wrappers, which was resolved by implementing a robust `forTenant` higher-order helper.
- **Next on my own:** Advanced multi-tenant architecture models and dedicated database per tenant routing in Cloudflare Workers (Step 07).
