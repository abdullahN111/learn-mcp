# Tenancy Architecture & Decision Record (TENANCY.md)

## Isolation Models Compared
1. **Shared Schema with Row-Level Security (RLS)**:
   - *Pros*: Low cost, simple migrations, great resource utilization.
   - *Cons*: Relies on RLS policies and transaction-level `set_config` being correctly applied on every query.
2. **Schema per Tenant**:
   - *Pros*: Logical separation per company.
   - *Cons*: Complex dynamic migration management across dozens or hundreds of schemas.
3. **Database per Tenant (Silo)**:
   - *Pros*: Absolute isolation and compliance for enterprise customers.
   - *Cons*: Higher cost, complex connection pool routing.

## Decision
- **Standard Tier**: Shared schema with forced RLS and transaction-scoped tenant context (`set_config('app.tenant_id', $1, true)`).
- **Enterprise Tier**: Dedicated Neon database routing via the tenant router.

## Tenant-Scoped Helpers & Envelope
- `tenantKey(ctx, ...parts)`: Builds namespaced KV keys (`org:<orgId>:...`).
- `tenantObjectName(ctx)`: Builds tenant-bound Durable Object names.
- `TenantEnvelope`: `{ orgId, userId, requestId }` carried across background tasks and events.
