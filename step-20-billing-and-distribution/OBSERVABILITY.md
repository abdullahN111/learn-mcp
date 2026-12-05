# Observability Guide — Stockroom MCP Server (`learn-mcp-step-20`)

Where to look when something breaks in production, how every request is logged and traced across Cloudflare Workers, Neon Postgres, Queues, Durable Objects, and Workflows, and how we guarantee secrets and raw PII never enter logs.

---

## 1. Cloudflare Configuration (`wrangler.jsonc`)

```jsonc
"observability": {
  "enabled": true,
  "head_sampling_rate": 1
}
```

- **Workers Logs:** Every `console.log` / `console.error` single-line JSON record from `src/observability.ts` is indexed in Cloudflare Workers Logs with 100% head sampling (`head_sampling_rate: 1`).
- **Workers Metrics & Analytics:** Cloudflare Dashboard → **Workers & Pages** → **`learn-mcp-step-20`** → **Metrics** shows request volume, error rate, p50/p99 CPU time, Durable Object requests, Queue backlog, and Workflow runs.
- **Live Streaming Tail:** Run `npx wrangler tail learn-mcp-step-20 --format json` during client testing to inspect structured events in real time.

---

## 2. Structured JSON Log Schema (`src/observability.ts`)

Every `/mcp` call, tool call, queue batch, and trace span emits a single-line JSON object with stable searchable keys:

| Field | Example | Purpose |
| --- | --- | --- |
| `timestamp` | `"2026-12-05T10:30:00.000Z"` | ISO-8601 UTC timestamp |
| `level` | `"info"` / `"warn"` / `"error"` | Severity for dashboard filtering |
| `event` | `"mcp.tool.completed"`, `"trace.span"`, `"mcp.request.unauthorized"`, `"queue.message.retry"`, `"domain_event.delivered"` | Event classifier |
| `request_id` | `"550e8400-..."` | Correlates HTTP request, Neon audit row, queue messages, and Workflow params |
| `trace_id` | `"tr_a1b2c3d4e5f6..."` | Correlates parent and child spans across services |
| `span_id` / `parent_span_id` | `"sp_..."` | Builds the span tree for one tool call |
| `org_id` | `"org_acme"` | Verified company ID (never from tool input) |
| `user_id` | `"user_alice"` | Verified user ID |
| `role` | `"admin"` / `"member"` / `"viewer"` | Verified live role from D1 / token |
| `tool` | `"list_orders"` | MCP tool name (for `tools/call`) |
| `duration_ms` | `42` | End-to-end latency in milliseconds |
| `outcome` | `"ok"` / `"denied"` / `"rate_limited"` / `"elicitation_requested"` / `"error"` | Fast count/alert dimension |
| `error_type` | `"insufficient_scope"` / `"database_error"` / `"rate_limit_exceeded"` | Low-cardinality error bucket (never raw SQL secrets) |

### Privacy & Secret Redaction Guarantee

Every string field (`detail`, `error_type`, `attributes`) passes through `redactSecrets()` (`src/security.ts`):
- Strips explicit runtime values of `DATABASE_URL`, `DIRECT_DATABASE_URL`, `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `STRIPE_SECRET_KEY`, and `STRIPE_WEBHOOK_SECRET`.
- Scrubs regex patterns for `postgres://...`, `Bearer ...`, JWTs (`eyJ...`), `sess_...`, Stripe keys (`sk_live_...`, `sk_test_...`, `whsec_...`), and 32+ hex secrets.
- Tool arguments (such as customer notes or CSV bodies) are **never** dumped into logs.

---

## 3. Custom Trace Spans Across Services

`withSpan()` propagates `trace_id` and `parent_span_id` through `AsyncLocalStorage`:

```text
mcp.tool (tool="bulk_import_orders", org_id="org_acme", user_id="user_alice")
 ├── db.tenant_tx (db_operation="imports.create", db_provider="neon")
 └── queue.publish.order_imports (queue="learn-mcp-step-20-order-imports", batch_count=1)

[Async consumer — linked via tenant.requestId]
queue.consume.order_imports
 └── queue.message.order_import (import_id="imp_...")
      └── db.tenant_tx (db_operation="imports.process_batch")

[Durable Workflow — linked via tenant.requestId]
mcp.tool (tool="generate_sales_report")
 ├── db.tenant_tx (db_operation="reports.create")
 └── workflow.start.sales_report (workflow="learn-mcp-step-20-generate-sales-report")
      ├── workflow.step.verify_starter_authority
      ├── db.tenant_tx (db_operation="reports.read_orders_page")
      └── workflow.step.compute_sales_summaries
```

---

## 4. Failure Diagnosis Playbook (Where to Look When Something Breaks)

| Symptom Reported by Client | Where to Look First | Filter / Command | Likely Root Cause & Fix |
| --- | --- | --- | --- |
| **Client gets HTTP 401 Unauthorized** | Workers Logs (`event = "mcp.request.unauthorized"`) | Filter `outcome = "denied"` and `error_type = "authentication_failed"` | Expired JWT/session, wrong `aud` or `iss`, or user removed from D1 `member` table. Re-authenticate via OAuth. |
| **Client gets HTTP 403 Forbidden** | Workers Logs + `list_audit_logs` tool | Filter `event = "mcp.tool.completed"` and `outcome = "denied"` | Missing granular OAuth scope (`insufficient_scope`) or non-admin calling an admin tool (`forbidden_role`), or untrusted browser `Origin`. |
| **Tool call feels slow (>2s)** | Workers Logs (`event = "trace.span"`) | Group by `trace_id` and compare `duration_ms` of `db.tenant_tx` vs `mcp.tool` | Cold Neon compute start or large unpaginated scan; check `db_operation` attribute. |
| **Bulk CSV import stuck or partially failed** | Workers Logs + `get_import_status` tool | Filter by `request_id` or `attributes.import_id`; inspect `queue.consume.order_imports_dlq` | Invalid customer/product IDs (recorded per-row in `import_rows`), revoked user role mid-import (`status = "refused"`), or transient Neon failure moved to DLQ after 3 retries. |
| **Sales report task paused or failed** | Cloudflare Dashboard → Workflows (`learn-mcp-step-20-generate-sales-report`) + `get_report_status` | Search by `report_id` (Workflow instance ID) | Report >12 months waiting in `input_required` for user confirmation, waiting in `awaiting_approval` for admin `approve_report`, or starter/approver demoted in D1 or company subscription cancelled. |
| **Monthly quota or Stripe webhook issue** | Workers Logs (`event = "billing.webhook.processed"`, `outcome = "quota_exceeded"`) + `get_my_plan` | Filter `org_id` or `event = "billing.webhook.rejected"` | Company hit Free/Pro/Team monthly limit in `org:<orgId>` DO, or Stripe webhook signature/timestamp/binding check failed. Verify `STRIPE_WEBHOOK_SECRET` and `https://learn-mcp-step-20.abddev.workers.dev/webhooks/stripe`. |
| **Rate limit hit unexpectedly** | Workers Logs (`outcome = "rate_limited"`) + `list_audit_logs` | Filter by `user_id` and `org_id` | User exceeded 120 reads/min or 20 writes/min in their `UserState` Durable Object (`org:<orgId>:user:<userId>`). Check `retryAfterSeconds`. |
| **Database error in production** | Workers Logs (`error_type = "database_error"`) | Filter `event = "trace.span"` and `attributes.span_name = "db.tenant_tx"` | Quoted `DATABASE_URL` secret (re-upload unquoted via `wrangler secret put`), Neon RLS policy mismatch, or missing migration on branch. |
