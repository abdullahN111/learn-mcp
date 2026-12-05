# Architecture & Enforced Boundaries — Stockroom Inventory (`learn-mcp-step-21`)

Stockroom Inventory is a multi-tenant inventory & purchasing MCP App built on Cloudflare Workers, Neon Postgres (3NF + forced RLS), D1 Auth, Durable Objects, Queues, Cloudflare Workflows, Skills over MCP, MCP Apps Generative UI, and Stripe Test-Mode Billing.

```mermaid
flowchart LR
  Clients["Claude / Gemini / ChatGPT"] -->|HTTPS /mcp + OAuth Bearer| Worker["Cloudflare Worker (learn-mcp-step-21)"]
  Worker -->|Live role & membership| D1["Cloudflare D1 (learn-mcp-auth-db)"]
  Worker -->|Single RLS tx boundary| Neon["Neon Postgres (11 forced-RLS inv_* tables)"]
  Worker -->|PO Drafts, Rate Limits, Monthly Quota| DO["Durable Object (InventoryUserState)"]
  Worker -->|Multi-step PO approval & delivery| WF["Cloudflare Workflow (PurchaseOrderApprovalWorkflow)"]
  Worker -->|Bulk CSV & Event Outbox| Q["Cloudflare Queues (stock-imports & events + DLQs)"]
  Worker -->|External Checkout & Signed Webhooks| Stripe["Stripe Test Mode"]
```

## Module Map

- `src/tenant-db.ts` — **SOLE** `@neondatabase/serverless` & `set_config('app.tenant_id', ...)` boundary (RULE-1).
- `src/user-state.ts` — **SOLE** Durable Object name builder (`org:<orgId>:user:<userId>`, `org:<orgId>`, `org:<orgId>:events`) (RULE-2).
- `src/security.ts` — JWT verification, RBAC/scope matrix (`inventory:read|write|admin`), HMAC-sealed `requestState`, prompt-injection framing, secret redaction, and `inv_audit_logs`.
- `src/billing.ts` — Stripe test-mode Checkout creation, HMAC-SHA256 webhook verification, server-side binding lookup, and monotonic event ordering.
- `src/inventory-data.ts` — 3NF inventory ledger queries, semantic retrieval engine with citations/abstention, and dashboard composition.
- `src/po-workflow.ts` — `PurchaseOrderApprovalWorkflow` (durable approval wait → live role+billing re-check → supplier send → delivery wait → receipt ledger commit).
- `src/stock-imports.ts` — Bulk CSV importer via Cloudflare Queues with per-row failure tracking and runtime authority checks.
- `src/events.ts` — Transactional outbox for `stock.low`, `po.approved`, `delivery.received` + SSRF-guarded webhooks.
- `src/skills/playbook.ts` — Shared `weekly-reorder-review` skill + private per-company reorder playbook (`cacheScope: "private"`).
- `widgets/` — 5 portable React MCP Apps widgets (`stock-table`, `reorder-form`, `po-card`, `inventory-dashboard`, `plan-usage`).

## Enforced Static Boundaries (`scripts/check-architecture.sh`)

1. **RULE-1A / 1B:** Only `src/tenant-db.ts` may import `@neondatabase/serverless` or call `set_config`.
2. **RULE-2:** Only `src/user-state.ts` may construct Durable Object IDs (`idFromName`).
3. **RULE-3:** Only `src/tenant-db.ts`, `src/security.ts`, and `src/billing.ts` may read secret environment keys.
4. **RULE-4:** Zero MCP tool input schemas may accept caller-supplied `orgId`/`org_id`/`userId`/`user_id`/`tenantId`/`tenant_id`.
5. **RULE-5A / 5B:** Files in `widgets/` never import `@neondatabase/serverless`, `../src/`, `process.env`, or raw HTML injection APIs.
