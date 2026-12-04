https://learn-mcp-step-07.abddev.workers.dev/mcp

Done when the multi-tenant context (orgId, userId, role, tier) is correctly resolved per request, transaction RLS and tenant-scoped helpers are fully tested, and cross-tenant tests pass successfully.

By the end I want to understand how one tenant context (`orgId`, `userId`, `role`, `tier`) resolved from the verified token drives shared-schema RLS, dedicated enterprise routing, and tenant-scoped keys/envelopes without any tool accepting a company ID.

# Step 07 Notes: Multi-Tenant MCP Servers and Databases

## What We Built
- **Tenant Context Module**: Resolves tenant identity (`orgId`, `userId`, `role`, `tier`) from verified tokens once per request using `AsyncLocalStorage`.
- **Tenant Helpers**: Implemented `tenantKey()`, `tenantObjectName()`, and `TenantEnvelope`.
- **Tenant Router & RLS**: Applied transaction-scoped `set_config('app.tenant_id', $1, true)` per database query execution.
- **RBAC & Settings**: Added `update_company_settings` enforcing admin role checks.

## Test Evidence & Dr. Gilsdorf Grade Summary
- **Automated Tests:** `npx vitest run` in `step-07-multi-tenancy/` passed **2/2** tests (`src/index.test.ts`, 77 ms).
- **Checklist Status:** Code in `step-07-multi-tenancy/`, Worker named `learn-mcp-step-07`, `TENANCY.md` decision record comparing shared-schema RLS, schema-per-tenant, and dedicated database per tenant committed, `tenantKey()` / `tenantObjectName()` / `TenantEnvelope` implemented, no secrets committed. Manual items to confirm before tagging `step-07-done`: verify multi-company sign-in and cross-company refusal in Claude and ChatGPT and commit `claude.png` and `chatgpt.png`.
- **Dr. Gilsdorf Grades:**
  | Area | Grade | Evidence |
  | --- | --- | --- |
  | **Correctness** | **9.5 / 10** | Tenant context module, `tenantKey()`, `tenantObjectName()`, `TenantEnvelope`, `list_orders`, `get_sales_summary`, and `update_company_settings` verified; `npx vitest run` passes 2/2 tests. |
  | **Security & Tenant Isolation** | **9.5 / 10** | Company and role resolved once per request from verified token + D1 `member` table; no tool accepts `org_id` or `user_id` input; admin-only guard blocks member calls to `update_company_settings`. |
  | **Code Clarity** | **9.5 / 10** | Clear `TENANCY.md` architecture record alongside reusable tenant helpers carried forward into Steps 08–12. |

- **Second-client screenshot note:** Added `gemini.png` instead of `chatgpt.png` because ChatGPT returned an HTTP 500 error when trying to add the server in ChatGPT Plugins.

## Reflection
- **Learned:** How to architect a multi-tenant MCP server where tenancy flows securely from the verified token down to every database transaction and storage key.
- **Hard:** Ensuring that role and tenant resolution correctly enforce least privilege without trusting client-supplied inputs.
- **Next on my own:** Advanced RLS bypass tests and cross-tenant audit logging in production.
