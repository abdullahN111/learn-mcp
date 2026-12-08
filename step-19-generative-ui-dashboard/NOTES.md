Live `/mcp` URL: https://learn-mcp-step-19.abddev.workers.dev/mcp

**Done when:** `learn-mcp-step-19` serves Stockroom's intent-driven Generative UI Sales Dashboard (`ui://stockroom/sales-dashboard.html`) built from an approved composable React component library (`KpiCardsPanel`, `ChartPanel`, `ForecastPanel`, `OrdersTablePanel`, `InsightsPanel`, `OpsStatusPanel`), exposes `compose_sales_dashboard`, `get_sales_forecast`, and `get_operations_snapshot` (28 tools total, 5 portable MCP Apps widgets) combining live Neon forced-RLS sales metrics, deterministic 3-month revenue forecasts, cited pgvector policy/product insights, per-user Durable Object drafts, Workflow reports, and company Domain Events, enforces strict tenant isolation and RBAC (`can_write`), passes all Vitest + 50-prompt evals + 7 architecture checks + 14 live smoke checks, and runs live on Cloudflare.

**By the end I want to understand:** how to implement the bootcamp's north star (*Generative UI + MCP*) safely using approved composable React panels instead of unverified model-generated HTML, how to map plain-language business intents to tools, skills, and widget layouts, and where generative UI outperforms a fixed dashboard versus where a fixed UI is still better.

## 10-Intent-to-UI Mapping

| # | Manager / Staff Intent | Tool(s) & Skill | Widget & Active Panels |
| --- | --- | --- | --- |
| 1 | *"Give me an executive overview of the business."* | `company-playbook` skill → `compose_sales_dashboard(intent="executive_overview")` | `SalesDashboard` (`kpi`, `chart`, `orders`, `ops`) |
| 2 | *"How did we do last quarter?"* | `compose_sales_dashboard(intent="quarterly_performance", period="last_quarter")` | `SalesDashboard` (`kpi`, `chart`, `orders`) |
| 3 | *"Show me next quarter's sales forecast."* | `get_sales_forecast()` | `SalesDashboard` (`kpi`, `forecast`, `chart`) |
| 4 | *"Which customers are driving our revenue?"* | `compose_sales_dashboard(intent="customer_deep_dive", dimension="customer")` | `SalesDashboard` (`kpi`, customer `chart`, `orders`) |
| 5 | *"Which products sell best & match ergonomic gear?"* | `compose_sales_dashboard(intent="product_performance", dimension="product", search_query=...)` | `SalesDashboard` (`kpi`, product `chart`, `insights`) |
| 6 | *"What's in flight right now (drafts, reports, events)?"* | `get_operations_snapshot()` | `SalesDashboard` (`kpi`, `ops`, `orders`) |
| 7 | *"Check sales numbers against our return policy."* | `compose_sales_dashboard(intent="policy_and_sales_review", search_query="returns")` | `SalesDashboard` (`kpi`, `chart`, `insights`, `orders`) |
| 8 | *"Just show our recent orders in a table."* | `list_orders()` | `OrdersTable` (`ui://stockroom/orders-table.html`) |
| 9 | *"Let me enter a new customer order."* | `open_order_form()` | `OrderForm` (`ui://stockroom/order-form.html`) |
| 10 | *"Generate our formal 2026 report for approval."* | `generate_sales_report(year=2026)` | `TaskStatus` (`ui://stockroom/task-status.html`) |

## Architecture & Resources

- **Worker:** `learn-mcp-step-19` (`https://learn-mcp-step-19.abddev.workers.dev/mcp`, Version ID `0558cc54-787c-4692-a4a8-e62ff1f1fa06`)
- **Approved Composable Widget Library (`widgets/components.tsx` + `widgets/sales-dashboard.tsx` → `SALES_DASHBOARD_HTML`, 541.1 KB):**
  - Renders only server-approved React panels (`kpi`, `chart`, `forecast`, `orders`, `insights`, `ops`) with host theme adaptation (`light`/`dark`), live in-widget period/dimension refresh via `app.callServerTool("compose_sales_dashboard", ...)`, follow-up drill-downs via `app.sendMessage(...)`, strict JSX text escaping (no raw HTML injection), zero `window.openai`, and RBAC-aware controls (`viewer` sees `read-only role` with no write buttons).
- **Pure Dashboard & Forecast Engine (`src/dashboard.ts`):** Deterministic OLS linear-trend 3-month forecast (`computeSalesForecast`, clamped `[-25%, +35%]` with `±15%/±18%/±21%` confidence cone), UTC period windows (`resolvePeriodWindow`), and intent defaults (`defaultPanelsForIntent`).
- **Updated Skill (`skills/monthly-sales-review/SKILL.md`):** Encodes the 10-intent-to-UI mapping and governance rules so Claude and Gemini pick the right dashboard layout vs focused widget.
- **Isolated Step 19 Resources:** Queues `learn-mcp-step-19-order-imports` (+ `-dlq`) and `learn-mcp-step-19-events` (+ `-dlq`), Workflow `learn-mcp-step-19-generate-sales-report`, D1 `learn-mcp-auth-db`, Durable Object `UserState`, Workers Logs (`head_sampling_rate: 1`), and CI workflow [`.github/workflows/step-19-ci.yml`](../.github/workflows/step-19-ci.yml).

## Retrospective: Where Generative UI Helps vs. Where a Fixed UI Is Better

- **Where Generative UI wins:**
  1. *Ad-hoc, cross-cutting manager questions* ("compare last quarter's Northwind orders against our return policy" or "show forecast + active drafts together") — composing 2–4 approved panels on demand eliminates clicking through 5 separate SaaS tabs and filters.
  2. *Zero onboarding / intent over navigation* — sales staff ask in plain English and immediately get live, filtered, drillable widgets with follow-up prompts wired straight back into the conversation.
  3. *Approved-parts safety (Lesson 20.10)* — letting the model pick from typed panels (`panels: ["kpi", "forecast", "insights"]`) delivers 90% of open-screen flexibility with 0% risk of broken layout or XSS injection.
- **Where a Fixed UI is still better:**
  1. *High-frequency, repetitive data entry* (e.g., entering 50 line items in a warehouse) — muscle memory, keyboard shortcuts, and fixed column layout outperform conversational turns; that is why we kept focused `OrderForm` and `bulk_import_orders`.
  2. *Audited, pixel-locked executive/regulatory reports* — finance teams expect identical PDF/table structure every month; `generate_sales_report` + `TaskStatus` serves that need better than a dynamically composed screen.
  3. *Multi-hour live monitoring walls* — a pinned browser dashboard with persistent WebSockets beats a chat thread that scrolls away.

## Verification & Test Evidence

- **Typecheck (`npm run typecheck`):** `tsc --noEmit` exited with code `0` (0 errors).
- **Vitest Suite (`npm test`):** `vitest run` — **1 test file passed, 15/15 tests passed** (`src/index.test.ts`), covering all Step 16–18 suites plus 3 new Step 19 suites (forecast math & period windows; `compose_sales_dashboard`, `get_sales_forecast`, `get_operations_snapshot` with Neon, pgvector insights, DO drafts, Workflow reports, viewer RBAC `can_write: false`, and strict `org_acme` vs `org_enterprise` isolation; `SalesDashboard` widget safety & all 20 dashboard eval prompts).
- **Automated Evals (Live `/mcp`):**
  - `npm run evals -- --offline --live-tools`: **30/30 passed** (28 live tools).
  - `npm run evals:dashboard -- --offline --live-tools`: **20/20 passed** (`evals/dashboard-evals.json` verified against live 28 tools & 5 `ui://` widgets; manual pass table in [`evals/dashboard-results.md`](./evals/dashboard-results.md)).
- **Architecture Gate (`bash scripts/check-architecture.sh`):** **7/7 boundary rules passed** (single `src/tenant-db.ts` driver, zero secret reads outside `tenant-db.ts`/`security.ts`, zero tenant-ID tool inputs, zero raw HTML injection in `widgets/`).
- **Live Cloudflare End-to-End Verification (`https://learn-mcp-step-19.abddev.workers.dev/mcp` — 14/14 passed):**
  - `/health` (`learn-mcp-step-19`), `/ready` (`status: "ready"`, secret-free), 401 unauth, Origin guard (evil=403, Claude/Gemini=200), dual `2025-11-25` & `2026-07-28` protocol, 28 tools with 0 tenant-ID inputs, live Neon `compose_sales_dashboard` (`org_acme` + pgvector insights), live cross-tenant isolation (`org_enterprise` zero `org_acme` leakage), live `get_sales_forecast` (`test_viewer` `can_write: false` + 3 projections), live `get_operations_snapshot` (DO draft + Workflow + Events), 403 `insufficient_scope`, `Cache-Control: private`, `_meta.ui.resourceUri` linkage, and all 5 portable MCP Apps widgets safe.

## Dr. Gilsdorf Grading Rounds

| Round | Correctness | Security, Isolation & RBAC | Generative UI Design & Clarity | Key Changes Made |
| --- | --- | --- | --- | --- |
| Round 1 | 9.2 / 10 | 9.5 / 10 | 9.4 / 10 | Vitest caught two sharp details: checking the compiled 541 KB bundle for React's own internal `dangerouslySetInnerHTML` string matched `react-dom`, AND a JSDoc comment in `widgets/components.tsx` mentioned that identifier (which would trip `check-architecture.sh` RULE-5B). |
| Round 2 | **9.8 / 10** | **9.8 / 10** | **9.7 / 10** | Cleaned widget source comments, updated `src/index.test.ts` and `scripts/smoke-test.mjs` to verify widget source files + zero `window.openai` + zero CDN URLs, updated `ARCHITECTURE.md`/`OBSERVABILITY.md`, verified `tsc --noEmit` (0 errors), `15/15` Vitest, `50/50` live evals, `7/7` architecture checks, and `14/14` live production checks on Cloudflare. |

## Submission Checklist Status

- [x] Code, composable widget library (`widgets/components.tsx`, `widgets/sales-dashboard.tsx`), dashboard tools (`src/dashboard.ts`, `src/index.ts`), updated skill, 20-prompt dashboard evals, and CI workflow in `step-19-generative-ui-dashboard/`; no secrets committed (`.dev.vars.example` only)
- [x] Deployed to Cloudflare Workers (`https://learn-mcp-step-19.abddev.workers.dev/mcp`) with dedicated D1 `learn-mcp-step-19-auth`, Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `DATABASE_URL` deleted), real Better Auth email+password OAuth (zero `test_*` tokens), TypeScript 7, Zod 4, no `nodejs_compat`, and ChatGPT CORS/`Accept` support
- [x] Tenant isolation: every dashboard intent, KPI, chart, forecast, pgvector insight, DO draft, Workflow report, and event is strictly scoped to the caller's company (verified in Vitest and live)
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] Review diff in GitHub Desktop, commit, update tag `step-19-done`, and push to fork

## Reflection

- **Learned:** Building Generative UI from an approved library of typed React panels (`kpi`, `chart`, `forecast`, `orders`, `insights`, `ops`) lets the model tailor screens directly to plain-language manager intents while preserving strict Neon RLS, viewer/admin RBAC, and zero-XSS JSX safety across Claude and Gemini.
- **Hard:** Combining live Neon aggregates, pgvector citations, Durable Object drafts, Workflow reports, and Domain Events into one sub-130 KB response without violating our single `src/tenant-db.ts` boundary or leaking untrusted data required factoring pure forecast/window math into `src/dashboard.ts` and checking widget source hygiene against `scripts/check-architecture.sh`.
- **Next on my own:** In Step 20, I will add Stripe test-mode plans, per-company usage limits, and marketplace directory packaging so Stockroom can monetize this Generative UI sales dashboard cleanly.
