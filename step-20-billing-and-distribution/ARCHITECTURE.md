# Architecture & Enforced Boundaries — Stockroom MCP Server (`learn-mcp-step-20`)

As coding agents write most incremental changes to Stockroom's MCP server, human reviewers cannot inspect every line of every diff. Instead, we govern the **shape of the system** with explicit module boundaries enforced automatically on every push by `scripts/check-architecture.sh` (Lesson 15.10: *Architecture is the control*).

> **Governance rule:** An AI agent may propose a change to a rule in `ARCHITECTURE.md` or `scripts/check-architecture.sh`, but must **never** weaken a rule and modify the code it governs in the same commit.

---

## Module Map

```text
src/
├── tenant-db.ts        # SOLE Neon Postgres driver + RLS transaction boundary
├── user-state.ts       # SOLE Durable Object name builder (org:<orgId>:...) + UserState DO
├── security.ts         # JWT verification, RBAC/scope matrix, sealed requestState, secret redaction, audit API
├── observability.ts    # Structured JSON logger + custom trace spans (withSpan)
├── health.ts           # /health & /ready binding/secret presence probes (no direct secret reads)
├── dashboard.ts        # Pure intent-to-panel, period window & deterministic sales forecast helpers
├── billing.ts          # Stripe test-mode Checkout, signed webhook verification, plan/quota enforcement
├── auth.ts             # Better Auth D1 adapter
├── imports.ts          # Bulk CSV queue producer/consumer helpers (calls tenant-db.ts)
├── workflow.ts         # GenerateSalesReportWorkflow entrypoint & report store (calls tenant-db.ts)
├── tasks.ts            # MCP Tasks protocol extension (tasks/get, list, result, cancel, update)
├── events.ts           # MCP Events extension + transactional outbox + SSRF webhook guard (calls tenant-db.ts)
├── skills/playbook.ts  # Shared + per-company Skills over MCP
└── index.ts            # Stateless createMcpHandler + OAuth endpoints + Worker fetch/queue entrypoints

widgets/                # Sandboxed React MCP Apps UIs (compiled into src/widgets/generated.ts)
├── orders-table.tsx
├── sales-chart.tsx
├── order-form.tsx
├── task-status.tsx
├── components.tsx      # Approved composable Generative UI panels (KPI, Chart, Forecast, Table, Insights, Ops)
├── sales-dashboard.tsx # Intent-driven SalesDashboard widget (ui://stockroom/sales-dashboard.html)
├── plan-usage.tsx      # Read-only PlanUsage widget (ui://stockroom/plan-usage.html; zero checkout inputs)
└── shared.ts
```

---

## Enforced Architecture Rules

Every rule below is checked automatically by `scripts/check-architecture.sh` locally and in GitHub Actions CI (`.github/workflows/step-20-ci.yml`).

### Rule 1 — Single Tenant Database Driver & RLS Transaction Boundary
- **Boundary:** ONLY `src/tenant-db.ts` may import `@neondatabase/serverless` or execute `set_config('app.tenant_id', ...)`.
- **Why:** If any tool, workflow, queue consumer, or resource opens its own `Pool` directly, it can accidentally forget `BEGIN` + `SELECT set_config('app.tenant_id', $1, true)` or skip `db.tenant_tx` trace spans, creating a cross-tenant data leak.
- **Allowed file:** `src/tenant-db.ts` only.

### Rule 2 — Single Durable Object Naming Boundary
- **Boundary:** ONLY `src/user-state.ts` may construct tenant-scoped Durable Object names (`org:${...}` / `idFromName(...)`).
- **Why:** Every Durable Object instance must be deterministically scoped to the verified `orgId` (`org:<orgId>:user:<userId>` or `org:<orgId>:events`) so two users with the same `userId` in different companies never collide.
- **Allowed file:** `src/user-state.ts` only.

### Rule 3 — Centralized Secret Access Boundary
- **Boundary:** ONLY `src/tenant-db.ts` (for `DATABASE_URL`), `src/security.ts` (for `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, and secret redaction), and `src/billing.ts` (for `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_PRICE_ID_*`) may read secret environment keys from `env` or `process.env`.
- **Why:** Prevents tools, widgets, or helpers from accidentally reading and returning credentials or bypassing secret redaction.
- **Allowed files:** `src/tenant-db.ts`, `src/security.ts`, `src/billing.ts` (and `src/index.test.ts` for test fixtures only).

### Rule 4 — No Caller-Supplied Tenant or User Identity in Tool Input Schemas
- **Boundary:** No MCP tool `inputSchema` in `src/index.ts` may declare `orgId`, `org_id`, `userId`, `user_id`, `tenantId`, or `tenant_id` as a parameter.
- **Why:** Identity and tenant scope MUST come exclusively from the verified OAuth token / D1 membership lookup in `TenantContext`, never from model-supplied arguments.
- **Allowed files:** None in tool schemas.

### Rule 5 — Strict Widget Sandbox Boundary
- **Boundary:** Files under `widgets/` must NEVER import `@neondatabase/serverless`, import from `../src/`, read `process.env`, or call `dangerouslySetInnerHTML`.
- **Why:** MCP Apps widgets run in untrusted host iframes and must communicate exclusively via standard `@modelcontextprotocol/ext-apps` tool calls and escape all data safely through React JSX.
- **Allowed files:** None in `widgets/`.

---

## What Static Architecture Checks Cannot Catch

`scripts/check-architecture.sh` is a fast, deterministic static gate—it is NOT a substitute for tests or reviews. Specifically, grep-based checks cannot catch:
1. Dynamic imports or runtime string concatenation (e.g., `import("@neondatabase/" + "serverless")`).
2. Logic errors inside an allowed module (e.g., forgetting `WHERE org_id = $1` inside a query passed to `runTenantTransaction`, which is why Neon forced RLS + cross-tenant Vitest tests also run in CI).
3. Indirect aliasing or re-exporting a forbidden dependency under a wrapper package name.
4. Semantic authorization flaws (e.g., assigning an overly permissive role in `TOOL_POLICIES`).
