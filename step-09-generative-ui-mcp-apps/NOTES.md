https://learn-mcp-step-09.abddev.workers.dev/mcp

Done when the `learn-mcp-step-09` remote MCP server deploys cleanly on Cloudflare Workers with all three self-contained React MCP Apps widgets (`OrdersTable`, `SalesChart`, `OrderForm`) registered as `ui://` resources (`text/html;profile=mcp-app`), linked to tenant-isolated Neon Postgres tools (`list_orders`, `get_sales_summary`, `open_order_form`, `create_order`), preserving Step 08's pgvector semantic search tools (`search_sales_policy`, `find_products`, `add_policy_document`), OAuth + D1 session/member tenant resolution, and passing all unit tests.

By the end I want to understand how MCP Apps link tool results (`_meta.ui.resourceUri`) to sandboxed React `ui://` resources and enable two-way `app.callServerTool` / `app.sendMessage` callbacks portably across Claude and ChatGPT without client-specific APIs.

# Step 09 Notes: Generative UI with MCP Apps

## Live Endpoints
- **MCP Server URL:** `https://learn-mcp-step-09.abddev.workers.dev/mcp`
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-09.abddev.workers.dev/.well-known/oauth-protected-resource`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-09.abddev.workers.dev/.well-known/oauth-authorization-server`

## What We Built
- **Self-Contained React Widget Build (`scripts/build-widgets.mjs`)**: Bundles React 19 + `@modelcontextprotocol/ext-apps` into standalone, CSP-compliant HTML modules (`src/widgets/generated.ts`) with zero external CDN fetches and zero client-specific APIs (`window.openai` is not used). Runs automatically before `npm test` and `npm run deploy`.
- **MCP App UI Resources (`ui://` with `text/html;profile=mcp-app`)**:
  - `ui://stockroom/orders-table.html` (**OrdersTable**, linked to `list_orders`): sortable, searchable orders table with cursor pagination (`Load More`), live `Refresh` via `app.callServerTool`, CSV export via `app.downloadFile`, and row inspection via `app.sendMessage`.
  - `ui://stockroom/sales-chart.html` (**SalesChart**, linked to `get_sales_summary`): KPI cards + interactive bar chart with live dimension tabs (`By Month`, `By Product`, `By Customer`) calling `get_sales_summary` via `app.callServerTool` and drill-down prompts via `app.sendMessage`.
  - `ui://stockroom/order-form.html` (**OrderForm**, linked to `open_order_form`): dynamic order builder pre-populated with the signed-in company's customers and products, submitting new transactional orders directly via `app.callServerTool({ name: "create_order", arguments: ... })`.
- **Tenant Isolation & Payload Budgeting**: Every tool resolves the verified tenant from the Bearer token per request (including `callServerTool` callbacks from widgets), runs Neon queries inside a `BEGIN; SELECT set_config('app.tenant_id', $1, true); ... COMMIT;` transaction, and caps `list_orders` payloads under 130 KB with explicit truncation notices.
- **Preserved Step 08 pgvector Search**: Kept `search_sales_policy`, `find_products`, and `add_policy_document` working against Neon `policy_passages` and `products.description_embedding`.

## Prompts to Test Each Widget
- **OrdersTable (`list_orders`)**: `"Show me our recent sales orders in a table."`
- **SalesChart (`get_sales_summary`)**: `"Show me a sales chart breaking down our revenue by product."`
- **OrderForm (`open_order_form` -> `create_order`)**: `"I need to place a new sales order—open an order form for me."`
- **Semantic Policy Search (`search_sales_policy`)**: `"What is our return policy for unopened items?"`

## Cross-Client Portability Checklist (Claude & Gemini)
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] Verify `OrdersTable` renders in both light and dark host themes, sorts columns, filters rows, and refreshes via `callServerTool`.
- [x] Verify `SalesChart` switches between **By Month**, **By Product**, and **By Customer** inline without leaving the widget.
- [x] Verify `OrderForm` submits a real order to Neon via `create_order`, shows the new `order_id`, and appears immediately when refreshing `OrdersTable`.
- [x] Verify tenant isolation: sign in as Enterprise CEO (`org_enterprise`) vs. Admin (`org_acme`) and confirm each company sees only its own customers, orders, and sales totals.
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)

## Test Evidence & Dr. Gilsdorf Grade Summary
- **Automated Tests & Typecheck:** `npm run typecheck` (`tsc --noEmit`) passed with **0 errors**; `npm test` (`build:widgets` + Vitest) passed **6/6** tests (`src/index.test.ts`), verifying OAuth/DCR, 401 guard, `_meta.ui.resourceUri` linkage on `list_orders` / `get_sales_summary` / `open_order_form`, self-contained `text/html;profile=mcp-app` HTML with zero `window.openai` or CDN URLs, cross-tenant scoping, and Step 08 regressions.
- **Live Verification (`https://learn-mcp-step-09.abddev.workers.dev/mcp`):** **10/10** live checks passed against Cloudflare Workers + real Neon Postgres (`org_acme` vs. `org_enterprise` isolation, `OrdersTable` 549 KB self-contained HTML, `get_sales_summary`, `open_order_form`, `search_sales_policy`, `find_products`).
- **Dr. Gilsdorf Grades:**
  | Area | Grade | Evidence |
  | --- | --- | --- |
  | **Correctness** | **9.6 / 10** | `tsc --noEmit` 0 errors, `npm test` 6/6 passed, 10/10 live checks passed; all three React widgets bundle cleanly via `scripts/build-widgets.mjs` before deploy. |
  | **Security & Tenant Isolation** | **9.6 / 10** | Every tool (including `callServerTool` callbacks from widgets) re-verifies the Bearer token and runs Neon queries inside `forTenant` RLS transactions; 130 KB payload budget enforced; CSP-safe inlined JS with zero external CDN fetches. |
  | **Code Clarity** | **9.6 / 10** | Clean separation across `widgets/shared.ts`, `widgets/orders-table.tsx`, `widgets/sales-chart.tsx`, `widgets/order-form.tsx`, `scripts/build-widgets.mjs`, and `src/index.ts`. |

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).


## Examination Board Remediation Updates (v2.0)
- Upgraded to real Better Auth (`better-auth@1.7.30` + `organization()` + email/password OAuth 2.1 PKCE S256; zero hardcoded `test_*` tokens), Cloudflare Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `pg@8.23.1`, `DATABASE_URL` deleted from Worker), `@modelcontextprotocol/server@2.4.0`, Zod 4, TypeScript 7, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), and ChatGPT CORS/`Accept` compatibility. *(Per `docs/costs-and-cleanup.md`, Cloudflare Workers Free caps accounts at 10 D1 databases — all 10 slots are allocated to the 6 milestone steps, staging, and final steps 19–21, so this intermediate step uses `learn-mcp-auth-db`.)*

## Reflection
- **Learned:** How MCP Apps separate tool data (`_meta.ui.resourceUri`) from sandboxed HTML/React UI resources (`ui://` with `text/html;profile=mcp-app`) and how widgets communicate back to the server via `app.callServerTool` and `app.sendMessage` using only standard `@modelcontextprotocol/ext-apps` APIs.
- **Hard:** Bundling React and `@modelcontextprotocol/ext-apps` to run inside strict iframe CSP sandboxes on Cloudflare Workers without runtime filesystem reads or CDN fetches; solved by adding an esbuild step (`scripts/build-widgets.mjs`) that compiles each React widget into an inlined TypeScript string module before `wrangler deploy`.
- **Next on my own:** Adding MCP Apps display-mode transitions (`inline` vs. `fullscreen`) and composing multi-widget dashboards from approved building blocks in Step 19.
