# Observability Guide — Stockroom Inventory (`learn-mcp-step-21`)

- **Workers Logs (`wrangler.jsonc`):** `observability.enabled = true`, `head_sampling_rate = 1`. Live tail: `npx wrangler tail learn-mcp-step-21 --format json`.
- **Structured JSON Events (`src/observability.ts`):** Every `/mcp` request, tool call, DB transaction (`db.tenant_tx`), Queue batch (`queue.consume.stock_imports`), and Stripe webhook emits single-line JSON with `request_id`, `trace_id`, `span_id`, `org_id`, `user_id`, `role`, `tool`, `duration_ms`, and `outcome`.
- **Redaction Guarantee:** All string attributes pass through `redactSecrets()` before reaching stdout or `inv_audit_logs`.
- **Failure Diagnosis Quick Table:**
  - **401 Unauthorized:** Inspect `mcp.request.unauthorized`; check JWT `aud`/`iss`/`exp` or D1 `member` row.
  - **403 Forbidden:** Inspect `inv_audit_logs` via `list_audit_logs`; check `insufficient_scope`, `forbidden_role`, or untrusted `Origin`.
  - **PO stuck in `pending_approval` or `sent`:** Check Cloudflare Workflows (`learn-mcp-step-21-po-approval`) + `get_purchase_order`; verify manager called `approve_purchase_order` or dock clerk called `confirm_po_delivery`.
  - **Quota / Stripe Webhook issue:** Inspect `stripe.webhook.*` logs and `get_my_plan`; verify `STRIPE_WEBHOOK_SECRET` and `https://learn-mcp-step-21.abddev.workers.dev/webhooks/stripe`.
