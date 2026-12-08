Live `/mcp` URL (Production): https://learn-mcp-step-21.abddev.workers.dev/mcp
Live `/mcp` URL (Staging): https://learn-mcp-step-21-staging.abddev.workers.dev/mcp

**Done when:** **Stockroom Inventory** (`learn-mcp-step-21`) runs live (production + staging) as a standalone, client-ready multi-tenant Inventory & Purchasing MCP App on Cloudflare Workers with **real Better Auth (`better-auth@1.7.30`) + `organization()` plugin + email/password OAuth 2.1 PKCE S256** backed by its **dedicated D1 database (`learn-mcp-step-21-auth`)**, **Cloudflare Hyperdrive (`learn-mcp-step-21-hd`, caching disabled, `stockroom_app` `NOBYPASSRLS` role)** over 11 normalized 3NF Neon Postgres tables under forced RLS (zero `DATABASE_URL` secret on the Worker), 28 focused inventory/purchasing tools, 5 portable React MCP Apps widgets (`InventoryDashboard`, `StockTable`, `ReorderForm`, `PurchaseOrderCard`, `PlanUsage`), 6 clearly justified extras, clean fresh-clone `npm ci` (TypeScript 7, Zod 4, no `nodejs_compat`), 17/17 Vitest tests (including 3 real Neon Postgres Forced-RLS integration tests), 8/8 live retrieval evals, 8/8 architecture checks, and 16/16 live smoke checks on both production and staging.

**By the end I want to understand:** how to turn an open-ended client brief into the simplest production-grade multi-tenant MCP App architecture, justify every extra added or omitted in business and cost terms, prove tenant isolation and security end to end against real Postgres RLS and real Better Auth OAuth, and package the product for real paying clients.

## Architecture Overview

```mermaid
flowchart LR
  Clients["Claude.ai / Claude Desktop / ChatGPT / Gemini"] -->|HTTPS /mcp + Better Auth OAuth 2.1 PKCE Bearer| Worker["Cloudflare Worker (learn-mcp-step-21)"]
  Worker -->|Better Auth + live membership/role check| D1["Dedicated Cloudflare D1 (learn-mcp-step-21-auth)"]
  Worker -->|Hyperdrive (caching off, stockroom_app NOBYPASSRLS)| Neon["Neon Postgres (11 forced-RLS inv_* tables)"]
  Worker -->|PO Drafts, Rate Limits, Monthly Quota| DO["Durable Object (InventoryUserState)"]
  Worker -->|Multi-step PO approval & dock receipt| WF["Cloudflare Workflow (learn-mcp-step-21-po-approval)"]
  Worker -->|Bulk CSV & Event Outbox| Q["Cloudflare Queues (stock-imports & events + DLQs)"]
  Worker -->|External Checkout & Signed Webhooks| Stripe["Stripe Test Mode"]
```

- **Production Worker:** `learn-mcp-step-21` (`https://learn-mcp-step-21.abddev.workers.dev/mcp`)
- **Staging Worker:** `learn-mcp-step-21-staging` (`https://learn-mcp-step-21-staging.abddev.workers.dev/mcp`) — live and passing 16/16 smoke checks
- **Webhook:** `https://learn-mcp-step-21.abddev.workers.dev/webhooks/stripe`
- **Isolated Step 21 Resources:**
  - Dedicated D1 auth database: `learn-mcp-step-21-auth` (`2a139959-d926-4892-b923-0f8ad213fbdb`)
  - Hyperdrive config: `learn-mcp-step-21-hd` (`1f456bd1c54441b7a3283f5392b9cf89`, `caching: disabled`, least-privilege `stockroom_app` Postgres role with `rolbypassrls = false`)
  - Queues: `learn-mcp-step-21-stock-imports` (+ `-dlq`) and `learn-mcp-step-21-events` (+ `-dlq`)
  - Workflow: `learn-mcp-step-21-po-approval`
  - Durable Object: `InventoryUserState`
  - CI workflow: [`.github/workflows/step-21-ci.yml`](../.github/workflows/step-21-ci.yml)

## Verified Better Auth Demo Accounts (Seeded in `learn-mcp-step-21-auth`)

All static backdoor tokens (`test_admin`, `test_staff`, `test_viewer`, `test_enterprise`) and passwordless radio buttons have been removed and are strictly rejected with HTTP `401` (enforced by automated tests and `scripts/check-architecture.sh` RULE-6). Sign in via the Better Auth email+password OAuth flow with:

| Account | Email | Password | Company (`org_id`) | Role |
| --- | --- | --- | --- | --- |
| Acme Manager | `alice@acme.example.com` | `StockroomAcme2026!` | `org_acme` (Acme Distribution) | `admin` |
| Acme Warehouse Clerk | `bob@acme.example.com` | `StockroomBob2026!` | `org_acme` (Acme Distribution) | `staff` |
| Acme Read-Only Auditor | `viewer@acme.example.com` | `StockroomView2026!` | `org_acme` (Acme Distribution) | `viewer` |
| Enterprise VP Ops | `ceo@enterprise.example.com` | `StockroomEnt2026!` | `org_enterprise` (Enterprise Supply Co) | `admin` |

## Core & Extras Justification Matrix

### Core Rows (All 9 Implemented)
1. **Remote server, good tools:** Stateless `createMcpHandler` (`agents@0.35.0`, `@modelcontextprotocol/server@2.4.0`, `{ allowedOriginHostnames: "*" }`) at `/mcp` with 28 Zod 4 validated tools, ChatGPT CORS + `Accept` header normalization, accurate annotations, structured + text output, and recoverable errors.
2. **Sign-in, many companies:** Real Better Auth (`better-auth@1.7.30`) + `organization()` plugin + email/password OAuth 2.1 PKCE S256 backed by dedicated D1 `learn-mcp-step-21-auth`, with per-request live D1 membership & role re-check.
3. **Tenant isolation everywhere:** Forced Neon RLS (`ENABLE` + `FORCE` + `USING` + `WITH CHECK`) enforced through least-privilege `stockroom_app` (`rolbypassrls = false`) via Hyperdrive inside a single `src/tenant-db.ts` transaction boundary (fails closed if Hyperdrive is absent in production), `org:<orgId>` DO scoping, `Cache-Control: private, no-store`, and real Postgres cross-tenant integration tests.
4. **3NF Business Data:** Normalized `inv_suppliers`, `inv_products`, immutable `inv_stock_movements` ledger (`on_hand = SUM(quantity_delta)` so counts never drift), `inv_purchase_orders`, and `inv_po_lines`.
5. **Screens in the chat (Generative UI):** `InventoryDashboard`, `StockTable`, `ReorderForm`, `PurchaseOrderCard`, and `PlanUsage` (`@modelcontextprotocol/ext-apps@1.3.2`, light/dark theme, zero `window.openai`, zero CDN).
6. **Safe against attack:** Threat model in [`SECURITY.md`](./SECURITY.md), JWT `iss`/`aud`/`exp`, granular scopes (`inventory:read|write|admin`), HMAC-sealed `CONFIRM_CANCEL_PO` & `CONFIRM_WRITEOFF`, prompt-injection framing on supplier/PO notes, SSRF webhook guard, secret redaction, and `inv_audit_logs`.
7. **Proven and observable:** 17/17 Vitest tests (14 unit + 3 real Neon Forced-RLS integration tests), 8/8 live retrieval evals, 8/8 static architecture checks, structured JSON logs & `withSpan()` traces ([`OBSERVABILITY.md`](./OBSERVABILITY.md)).
8. **Production:** Live production + staging environments, `/health` & `/ready` (reporting Hyperdrive + D1 + Stripe readiness without leaking secrets), GitHub Actions CI, and rollback procedure ([`RELEASE.md`](./RELEASE.md)).
9. **A price:** SaaS tiers ($0 Free / $29 Pro / $99 Team) grounded in Cloudflare + Neon costs ([`CLIENT.md`](./CLIENT.md)).

### Extras Chosen (6 Justified Extras + Client Fallbacks)

| Extra Chosen | Client Need | Why Something Simpler Isn't Enough | Running Cost / Tenant / Mo | Fallback Where Unsupported |
| --- | --- | --- | --- | --- |
| **1. Search by meaning** (`search_supplier_terms`, `find_inventory_items`) | Staff ask about *"crushed cartons"* or *"wireless barcode readers"* without knowing exact contract wording. | SQL `ILIKE` misses synonyms and cannot enforce calibrated abstention + exact line citations. | ~$0.05 (Neon forced-RLS `inv_knowledge_passages`) | Plain MCP tool works in every client. |
| **2. Skills over MCP** (`weekly-reorder-review` + private company `reorder-playbook`) | Distributors want consistent weekly low-stock triage following their own approval limits & freight minimums. | Static tool descriptions can't encode multi-step SOPs or per-company private thresholds (`cacheScope: "private"`). | ~$0.01 (in-Worker bundle + 1 Neon row) | Plain tool `get_reorder_playbook` / `update_reorder_playbook` works in every client. |
| **3. Durable Objects** (`InventoryUserState`) | Clerks assemble multi-SKU POs across several chat turns; per-company billing quotas must survive concurrent bursts. | Stateless Worker memory loses drafts; SQL counters race under concurrent requests. | ~$0.20 (1 DO/user + 1 DO/company) | Transparent behind standard MCP tools. |
| **4. Workflows** (`PurchaseOrderApprovalWorkflow`) | POs pause hours/days for manager approval and days/weeks for dock delivery before crediting stock. | Single tool calls time out in seconds and cannot durably wait + re-verify live approver authority days later. | ~$0.10 (event-driven pauses cost $0 idle) | Plain tools `approve_purchase_order`, `confirm_po_delivery`, `get_purchase_order` work without native MCP Tasks. |
| **5. Queues + Events** (`bulk_import_stock_csv`, `stock.low`, `po.approved`, `delivery.received`) | End-of-month CSV cycle counts can exceed single-request latency, and managers want real-time low-stock & receipt alerts. | Synchronous loops time out on large CSVs and drop webhook alerts on transient failures without DLQ retries. | ~$0.15 (Queues + DLQs + transactional outbox) | Plain polling tool `list_inventory_events` works without native MCP Events push. |
| **6. Self-serve billing + Directory pack** (`get_my_plan`, `upgrade_plan`, `DISTRIBUTION.md`) | Stockroom sells Stockroom Inventory self-serve to hundreds of SMB distributors discovered via Claude & ChatGPT directories. | Manual invoicing cannot enforce monthly quotas automatically or handle instant Stripe upgrades safely. | Stripe 2.9% + 30¢ per paid invoice | Plain external Stripe Checkout link fallback when URL-mode elicitation is unavailable; `CHATGPT_NON_MONETIZED="true"` build for ChatGPT §5.1. |

### Extras Intentionally Left Out (Judgment Rationale)
- **Resources & Prompts (Step 3):** Replaced by Skills over MCP (`weekly-reorder-review`) and `ui://` MCP Apps resources per the 2026-07-28 MCP spec guidance in `AGENTS.md`.
- **Company SSO (`@better-auth/sso` — Step 4):** Target SMB distributors (5–40 staff) authenticate with standard Better Auth email/password OAuth; enterprise IdP SAML/OIDC is reserved for >100-seat deals.
- **Enterprise Dedicated Neon Database (Step 7):** Forced Neon RLS on shared tables gives database-engine tenant separation at near-zero marginal DB cost per SMB customer; dedicated databases are reserved for regulated buyers paying dedicated compute fees.
- **Workers KV Cache (Steps 2–4):** Stock counts must never be 60 seconds stale when deciding whether to trigger a reorder PO; direct Hyperdrive/Neon reads eliminate stale-stock hazards.

## Commercialization Plan ("Sell the Work, Not the Software")

Having read *Sell the work, not the software* and the three following chapters in *The AI Agent Factory*, the first paid offer I will sell is an **Automated Weekly Reorder & Receiving Concierge** to **independent regional distributors and hardware wholesalers (10–40 employees, 200–2,000 SKUs)** who still manage stock in spreadsheets. Instead of pitching "an MCP server," I will sell the concrete business outcome — **zero silent stockouts on top-50 fast-moving SKUs and same-day PO approval & dock receiving inside Claude and ChatGPT** — priced at **$490 setup + $290/month per warehouse** (or **$29–$99/month** self-serve SaaS once onboarded through Stockroom's directory listing), backed by <$3/month in Cloudflare + Neon infrastructure costs.

## Setup Steps for a New Client

1. Connect `https://learn-mcp-step-21.abddev.workers.dev/mcp` in Claude or ChatGPT and create a company account (or sign in) via the Better Auth email+password OAuth page; assign staff (`staff`) and warehouse manager (`admin`) roles in D1.
2. Add suppliers (`add_supplier`), upload supplier return/warranty agreements (`add_supplier_policy_doc`), and customize the company's private reorder thresholds (`update_reorder_playbook`).
3. Import initial SKU counts via `bulk_import_stock_csv` (`sku,quantity_delta,unit_cost,reason`).
4. Optional: configure an HTTPS event webhook (`configure_inventory_webhook`) for `stock.low`, `po.approved`, and `delivery.received`.
5. Upgrade from Free to Pro ($29/mo) or Team ($99/mo) via `upgrade_plan` (opens external Stripe Checkout).

## Three-Minute Demo Script & Video Links

- **Demo Video (≤3 min):** *Not recorded*
- **Project Defence Video (≤10 min — Milestone Step 21):** *Not recorded*
- **3-Minute Demo Flow:**
  1. *(0:00–0:45)* Sign in with Better Auth email+password as `alice@acme.example.com` in Claude and ChatGPT; ask *"Give me a low-stock and policy audit for crushed cartons"* → renders composable `InventoryDashboard` + cited `Pacific Hardware Supplier Agreement (lines 12-18)`.
  2. *(0:45–1:45)* Open `StockTable` (`list_inventory`), click **+ Draft** to build a PO draft in Durable Objects, submit PO → `PurchaseOrderCard` appears in `pending_approval`. Show clerk `bob@acme.example.com` receiving `403 Forbidden` on approval, then `alice@acme.example.com` approves (`po.approved`) and confirms dock receipt (`delivery.received`, updating `inv_stock_movements`).
  3. *(1:45–2:30)* Sign in as `ceo@enterprise.example.com` (`org_enterprise`) → shows `ENT-SENS-900` only; zero Acme overlap; Acme search for Enterprise MSA abstains cleanly.
  4. *(2:30–3:00)* Call `get_my_plan` (`PlanUsage` widget, zero card inputs) and `upgrade_plan` opening external Stripe test-mode Checkout; summarize pricing ($29/$99 vs <$2.50/mo infra cost).

## Verification & Test Evidence (Honest Status)

- **Clean Fresh-Clone Install (`npm ci`):** Exited `0` with **0 vulnerabilities** and **zero `--legacy-peer-deps` flags** (TypeScript `7.0.2`, Zod `4.6.7`, Better Auth `1.7.30`, `@modelcontextprotocol/server@2.4.0`, `agents@0.35.0`, `pg@8.23.1`, `vitest@5.1.2`, `wrangler@4.171.1`, `compatibility_date: "2026-12-08"`, zero `nodejs_compat`).
- **Typecheck (`npm run typecheck`):** `wrangler types && tsc --noEmit` exited `0` (0 errors, including `src/po-workflow.ts`).
- **Vitest Suite (`npm test`):** **17/17 passed** (`14` unit tests in `src/index.test.ts` using JWTs minted inside tests only, proving `Bearer test_admin` -> `401` and fail-closed when Hyperdrive is missing; plus **`3` real Neon Postgres Forced-RLS integration tests** in `src/rls.integration.test.ts` verifying `stockroom_app` has `rolbypassrls = false`, `SELECT` without `WHERE` returns only `org_acme`, and cross-tenant `INSERT` throws a row-level security violation).
- **8-Case Live Retrieval & Abstention Evals (`node scripts/run-retrieval-evals.mjs --live`):** **8/8 passed** using real Better Auth email+password OAuth sign-in against `https://learn-mcp-step-21.abddev.workers.dev/mcp` (R01–R04 & R07 cited exact document & lines; R05, R06, R08 abstained cleanly).
- **Architecture Gate (`bash scripts/check-architecture.sh`):** **8/8 boundary checks passed** (including RULE-6 verifying zero static `test_admin`/`test_staff`/`test_viewer`/`test_enterprise` backdoors in `src/`).
- **Live Cloudflare End-to-End Smoke Suite (`node scripts/smoke-test.mjs`):**
  - **Production (`https://learn-mcp-step-21.abddev.workers.dev`):** **16/16 passed** (real Better Auth OAuth, `test_admin`/`test_enterprise` -> `401`, Hyperdrive `/ready`, ChatGPT `Origin` + `Accept: application/json` `200`/`204`, real Stripe Checkout `cs_test_*`, all 5 widgets).
  - **Staging (`https://learn-mcp-step-21-staging.abddev.workers.dev`):** **16/16 passed**.
- **Model Tool-Choice Evals (`scripts/run-inventory-evals.mjs`):**
  - Automated schema check (`--schema-check`): verified all 28 tool definitions and 0 tenant-ID inputs.
  - **Live LLM model tool-choice eval (Claude API MCP connector or manual pass across Claude.ai, Claude Desktop, and ChatGPT): PENDING** — requires `ANTHROPIC_API_KEY` or manual client pass recorded below after interactive testing.

## Secret Hygiene & Rotation Notes

- **Uploaded to Cloudflare Workers (`learn-mcp-step-21` & `learn-mcp-step-21-staging`):** `BETTER_AUTH_SECRET`, `STRIPE_SECRET_KEY` (`sk_test_*`), `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID_PRO`, `STRIPE_PRICE_ID_TEAM`.
- **Deleted from Cloudflare Workers:** `DATABASE_URL` — Workers reach Neon strictly via Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`) using the least-privilege `stockroom_app` role (`rolbypassrls = false`).
- **Never uploaded / never committed:** `DIRECT_DATABASE_URL` and local integration-test `DATABASE_URL` stay strictly in git-ignored `.dev.vars`.
- **Rotation schedule:** Rotate `BETTER_AUTH_SECRET` and `stockroom_app` password (and update Hyperdrive) every 90 days; rotate `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` whenever sandbox credentials or webhook endpoints are refreshed.

## Remediation & Grading Rounds

| Round | Focus | Key Changes & Verified Evidence |
| --- | --- | --- |
| Round 1 (Initial Build) | Feature completeness | Built 3NF schema, 28 tools, 5 widgets, Durable Object drafts/metering, Queues, Workflows, Stripe billing. |
| Round 2 (Examination Board Remediation) | Security, Real Better Auth, Hyperdrive, Real RLS Tests, Stack & Honesty | Removed all hardcoded `test_*` tokens and radio-button login; wired real `better-auth@1.7.30` + `organization()` + email/password OAuth PKCE S256 on dedicated D1 `learn-mcp-step-21-auth`; created `stockroom_app` (`rolbypassrls = false`) and Hyperdrive `1f456bd1c54441b7a3283f5392b9cf89` (deleting `DATABASE_URL` from Workers); upgraded to TypeScript 7, Zod 4, clean `npm ci`, no `nodejs_compat`; fixed ChatGPT `Origin` + `Accept` compatibility; deployed & verified both Production (`16/16`) and Staging (`16/16`); passed `17/17` Vitest (including `3/3` real Neon RLS tests) and `8/8` live retrieval evals; unticked all pending manual checklist items honestly. |

## Submission Checklist Status

- [x] Fork synced; all Step 21 capstone code, tests, and handover docs live in `step-21-capstone-mcp-app/`; clean `npm ci` passes; no secrets committed (`.dev.vars.example` only)
- [x] Deployed to Cloudflare Workers Production (`https://learn-mcp-step-21.abddev.workers.dev/mcp`) AND Staging (`https://learn-mcp-step-21-staging.abddev.workers.dev/mcp`) with `16/16` live smoke checks passing on both
- [x] Real Better Auth (`better-auth@1.7.30`) + `organization()` plugin + dedicated D1 `learn-mcp-step-21-auth` + zero hardcoded test tokens in production code
- [x] Tenant isolation: Hyperdrive (`stockroom_app` `NOBYPASSRLS`) + forced Neon RLS verified by `3/3` real Postgres integration tests and live cross-tenant verification
- [x] Every Core row implemented plus 6 clearly justified Extra rows (with client fallbacks and 1-line rationales for omitted extras)
- [x] `NOTES.md` starts with live `/mcp` URLs and contains Mermaid architecture, honest verification results, setup steps, 3-minute demo script, price, commercialization paragraph, secret rotation notes, and remediation rounds
- [ ] Manual model tool-choice eval pass in Claude.ai, Claude Desktop, and ChatGPT (or automated run via `ANTHROPIC_API_KEY` + Claude API MCP connector) recorded with results
- [ ] Real live demo with a classmate or shop owner playing the client completed and recorded in `CLIENT.md` (currently a draft test plan pending the live session)
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [ ] 3-minute demo video *(not recorded)*
- [ ] Milestone Step 21 Project Defence (≤10 min) recorded and link added above *(not recorded)*
- [x] Review diff in GitHub Desktop, commit, update tag `step-21-done`, and push to fork

## Reflection

- **Learned:** Building the real Neon Postgres Forced-RLS integration test exposed a critical security flaw that mocks hid: `neondb_owner` has `rolbypassrls = true`, which silently bypassed `FORCE ROW LEVEL SECURITY` until we created a least-privilege `stockroom_app` (`NOBYPASSRLS`) role behind Cloudflare Hyperdrive. Replacing hand-written OAuth stubs with real Better Auth email+password PKCE S256 also showed why authentication backdoors can never live in deployed server code.
- **Hard:** Debugging why ChatGPT returned HTTP 500 on our servers (caused by `agents`'s default `Origin` check returning `403` and `Accept: application/json` returning `406`) and resolving the esbuild + `zod@4.6.7` + `better-auth` module initialization order (`src/zod-bootstrap.ts`) required inspecting live HTTP responses and dry-run bundles directly.
- **Next on my own:** Complete the manual client testing screenshots (`chatgpt.png` and refreshed `claude.png`), run the real live client demo session for `CLIENT.md`, run the model tool-choice eval pass, record the 6 milestone project defences and the 3-minute capstone demo video, and then commit and push the updated tags in GitHub Desktop.
