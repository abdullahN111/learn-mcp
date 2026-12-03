Done when the multi-tenant context (orgId, userId, role, tier) is correctly resolved per request, transaction RLS and tenant-scoped helpers are fully tested, and cross-tenant tests pass successfully.

# Step 07 Notes: Multi-Tenant MCP Servers and Databases

## What We Built
- **Tenant Context Module**: Resolves tenant identity (`orgId`, `userId`, `role`, `tier`) from verified tokens once per request using `AsyncLocalStorage`.
- **Tenant Helpers**: Implemented `tenantKey()`, `tenantObjectName()`, and `TenantEnvelope`.
- **Tenant Router & RLS**: Applied transaction-scoped `set_config('app.tenant_id', $1, true)` per database query execution.
- **RBAC & Settings**: Added `update_company_settings` enforcing admin role checks.

## Reflection
- **What I learned**: How to architect a multi-tenant MCP server where tenancy flows securely from the verified token down to every database transaction and storage key.
- **What was hard**: Ensuring that role and tenant resolution correctly enforce least privilege without trusting client-supplied inputs.
- **What I will learn next on my own**: Advanced RLS bypass tests and cross-tenant audit logging in production.
