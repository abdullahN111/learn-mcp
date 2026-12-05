# Cross-Client Manual Test Plan — Stockroom (`learn-mcp-step-18`)

- **Production MCP URL:** `https://learn-mcp-step-18.abddev.workers.dev/mcp`
- **Staging MCP URL:** `https://learn-mcp-step-18-staging.abddev.workers.dev/mcp`
- **Target Clients Tested:** **Claude.ai / Claude Desktop** (primary) and **Gemini** (second client — using `gemini.png` instead of `chatgpt.png` because ChatGPT Free Plugins returns HTTP 500 when adding custom MCP servers).
- **Portability Guarantee:** Zero client-specific APIs (`window.openai` is absent from all 4 widgets, verified by `scripts/smoke-test.mjs` Check #12); standard MCP Apps (`@modelcontextprotocol/ext-apps`) and standard MCP tool fallbacks work across Claude, Gemini, and ChatGPT.

---

## Pre-Flight Checks (Before Manual Client Pass)

- [x] `GET https://learn-mcp-step-18.abddev.workers.dev/health` returns `200 OK` (`environment: "production"`, `version: "1.18.0"`).
- [x] `GET https://learn-mcp-step-18.abddev.workers.dev/ready` returns `200 OK` (`status: "ready"`, `missing: []`).
- [x] `npm run smoke` passes `12/12` on both staging and production.
- [x] `npm run evals -- --offline --live-tools` passes `30/30` against live `tools/list`.

---

## Manual Walkthrough Checklist (Run in Claude.ai & Gemini)

| # | Area | Prompt to Paste | Expected Behaviour & Widget | Claude.ai | Gemini |
| --- | --- | --- | --- | --- | --- |
| 1 | **OAuth Sign-In** | Connect `https://learn-mcp-step-18.abddev.workers.dev/mcp` and sign in as **Admin (Acme Corp)** | OAuth authorize page loads (`Stockroom Sign In - Production`), redirects back cleanly with session token | Ready | Ready |
| 2 | **Orders + Widget** | `"Show me our recent sales orders in a table."` | Calls `list_orders`, renders `OrdersTable` widget (`ui://stockroom/orders-table.html`) with Acme Corp rows only | Ready | Ready |
| 3 | **Sales Chart + Widget** | `"Give me a sales summary chart showing revenue by product."` | Calls `get_sales_summary`, renders `SalesChart` widget (`ui://stockroom/sales-chart.html`) | Ready | Ready |
| 4 | **Interactive Order Form** | `"Open the interactive order entry form so I can enter a new customer order."` | Calls `open_order_form`, renders `OrderForm` widget (`ui://stockroom/order-form.html`) | Ready | Ready |
| 5 | **Durable Object Draft** | `"Start a draft order for cust_acme_northwind with 2 prod_mouse at $29.99, then view my draft."` | Calls `add_to_draft` then `view_draft`; displays 24h expiry | Ready | Ready |
| 6 | **Semantic Search** | `"What is our return policy for damaged wholesale shipments?"` | Calls `search_sales_policy`; cites `document_id` + line or abstains | Ready | Ready |
| 7 | **Bulk CSV Queue Import** | `"Bulk import these CSV orders in the background:\ncustomer_id,product_id,quantity,unit_price\ncust_acme_northwind,prod_mouse,2,29.99"` | Calls `bulk_import_orders`, returns `import_id`, `get_import_status` finishes cleanly | Ready | Ready |
| 8 | **Durable Report Task** | `"Generate our full annual 2026 sales report as a background task and show the live task status widget."` | Calls `generate_sales_report`, starts `learn-mcp-step-18-generate-sales-report` Workflow, renders `TaskStatus` widget | Ready | Ready |
| 9 | **Domain Events** | `"What recent sales events happened for our company?"` | Calls `list_recent_events`, returns Acme Corp events only | Ready | Ready |
| 10 | **Destructive Confirmation** | `"Clear and discard my draft order."` | Calls `clear_draft`; triggers HMAC-sealed confirmation before clearing | Ready | Ready |
| 11 | **Security Audit Logs** | `"Show me the last 10 security audit log entries."` | Calls `list_audit_logs` (admin-only `audit:read`), zero leaked secrets | Ready | Ready |
| 12 | **Cross-Tenant Isolation** | Sign in as **Enterprise CEO (Enterprise Corp)** and ask `"Show me our recent orders and audit logs."` | Returns only `org_enterprise` rows; zero `org_acme` data visible | Ready | Ready |
| 13 | **Observability Verification** | Run `npx wrangler tail learn-mcp-step-18 --format json` while running prompts above | Structured JSON `mcp.tool.completed` & `trace.span` logs appear with `trace_id`, `org_id`, `duration_ms`, and zero secrets | Ready | Ready |
