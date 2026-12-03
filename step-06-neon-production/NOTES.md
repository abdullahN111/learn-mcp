Done when production sales tools (list_orders, get_sales_summary, and create_order) are backed by Hyperdrive and Neon Postgres with row-level security enforced per transaction, and verified with passing unit tests.

# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security — Notes & Implementation Summary

- **What was built:** Upgraded the Neon Postgres sales backend with production-grade data access: connection pooling, transactional writes (`create_order`), paginated queries (`list_orders`), sales summaries (`get_sales_summary`), and transaction-scoped row-level security (`forTenant`).
- **Row-Level Security & Transactions:**
  - Every business query and write is wrapped in `forTenant(ctx, fn)`, which begins a transaction, sets `app.tenant_id` via `set_config('app.tenant_id', $1, true)`, executes the queries, and commits.
  - Ensures isolation between tenants at the database level as a secondary safety guard behind application logic.

### Reflection
- **What I learned:** How to combine Cloudflare Hyperdrive connection pooling with transaction-scoped RLS (`set_config` with `is_local = true`) to securely isolate multi-tenant data in PostgreSQL without leaking session state across pooled connections.
- **What was hard and how I got past it:** Managing correct parameter ordering and transaction lifecycles in async database wrappers, which was resolved by implementing a robust `forTenant` higher-order helper.
- **What I will learn next on my own:** Advanced multi-tenant architecture models and dedicated database per tenant routing in Cloudflare Workers (Step 07).
