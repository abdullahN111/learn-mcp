# Client Validation & Handover — Stockroom Inventory (`CLIENT.md`)

> **Status:** **Proposal, pricing, and acceptance test plan ready; LIVE CLIENT SESSION PENDING.**
> All automated acceptance checks below have been verified against the live Cloudflare Worker (`https://learn-mcp-step-21.abddev.workers.dev/mcp`) using real Better Auth email+password OAuth accounts (`alice@acme.example.com`, `bob@acme.example.com`, `ceo@enterprise.example.com`). Section 4 below will be updated with real verbatim feedback once the live walkthrough with a classmate or local shop owner is completed.

**Target Client Profile:** Independent SMB distributor / hardware & packaging wholesaler (10–40 employees, 1 warehouse, 200–2,000 active SKUs currently tracked in spreadsheets).

---

## 1. Discovery Guide & Pain Points Addressed

- **Current workflow targeted:** Shared Excel spreadsheets ("Master Stock.xlsx" and "Open POs.xlsx") updated manually by warehouse clerks, plus supplier PDFs buried in email threads.
- **Top 3 operational pain points solved:**
  1. *Silent stockouts on fast-moving consumables* (thermal shipping labels & corrugated mailers) because nobody checks reorder points until a packer grabs the last roll.
  2. *Slow PO approvals & lost receiving updates:* Clerks email the warehouse manager to approve a PO, wait two days, and forget to update stock when pallets arrive at the dock.
  3. *Unclear supplier return/warranty rules:* Clerks waste 20+ minutes digging through old emails when a shipment arrives with crushed cartons or a broken scanner.
- **Core security & UX requirements:**
  - Warehouse clerks (`staff`) can count stock and draft orders, but NEVER approve or cancel a PO without a verified `admin`/`owner`.
  - Works natively inside Claude and ChatGPT using standard MCP Apps widgets.
  - Strict database-level isolation (`FORCE ROW LEVEL SECURITY` with `NOBYPASSRLS` role `stockroom_app` via Hyperdrive) so two companies can never see each other's stock, POs, or supplier contracts.

---

## 2. One-Page Proposal

### In Scope (Delivered in v2.1)
- **Normalized 3NF Inventory Ledger (Neon Postgres + Hyperdrive + Forced RLS):** Suppliers, SKUs, immutable `inv_stock_movements` ledger, Purchase Orders + line items, and low-stock alerts (`stock.low`).
- **Real Better Auth Identity & RBAC:** Email+password OAuth 2.1 PKCE S256 backed by dedicated D1 (`learn-mcp-step-21-auth`) with per-request live membership/role checks.
- **5 Intent-Driven Interactive Screens in Chat:** `InventoryDashboard` (executive KPIs & low-stock queue), `StockTable` (filterable bins + one-click PO draft), `ReorderForm` (live supplier-filtered PO creation), `PurchaseOrderCard` (approval & dock delivery tracker), and read-only `PlanUsage`.
- **Durable PO Approval & Delivery Workflow (Cloudflare Workflows):** Staff submit PO → pauses for Manager live-role-verified approval → sends to supplier (`po.approved`) → pauses for dock receipt → posts normalized `receipt` entries to the stock ledger (`delivery.received`).
- **Grounded Supplier Terms Search:** Natural-language Q&A over supplier return/warranty agreements citing exact document titles & line numbers, or explicitly abstaining when undocumented.
- **Operational Extras:** Multi-turn DO PO Draft Builder, Queues Bulk CSV cycle-count importer, private per-company Reorder Playbook Skill, and self-serve Stripe test-mode plans.

### Out of Scope (Deferred to Phase 2)
- Direct EDI/AS2 automated transmission to supplier ERP portals (POs currently emit `po.approved` webhook/outbox events for email or Zapier dispatch).
- Multi-warehouse bin-to-bin transfer orders (v2.1 covers single-warehouse bin tracking per company).
- Enterprise SAML SSO (`@better-auth/sso`) and dedicated single-tenant Neon databases (available on custom Enterprise contracts).

---

## 3. Pricing & Unit Economics (Cloudflare + Neon Costs Behind the Price)

| Tier | Monthly Price | Included Quota | Target Customer | Est. Infrastructure Cost / Company / Mo | Gross Margin |
| --- | --- | --- | --- | --- | --- |
| **Free (Trial)** | **$0 / mo** | 50 metered calls (demo headroom configured in Neon), 25 CSV rows/import | Evaluation / solo owner | ~$0.05 (Workers shared slice + Neon shared RLS rows) | Lead gen |
| **Pro (Recommended for SMB)** | **$29 / mo** | 2,000 metered calls, 500 CSV rows/import | Small distributor (3–10 staff) | **~$0.65 / mo** (Workers + DO ~$0.25, Queues/Workflows ~$0.15, Neon shared compute share ~$0.25) | **~97.7%** |
| **Team (Multi-Shift Warehouse)** | **$99 / mo** | 15,000 metered calls, 5,000 CSV rows/import | Growing distributor (10–40 staff) | **~$2.40 / mo** (Workers + DO ~$0.90, Queues/Workflows ~$0.60, Neon compute share ~$0.90) | **~97.6%** |

*Rationale:* Pricing **Pro at $29/mo** and **Team at $99/mo** undercuts legacy inventory ERPs ($299–$600/mo) by 5–10× while leaving >97% software gross margin above Cloudflare Workers ($5/mo base) and Neon Launch (~$19/mo shared across dozens of RLS-isolated SMB tenants).

---

## 4. Live Client Demo Session Notes (PENDING REAL PARTICIPANT)

- **Participant name / role:** *[Pending — run 15-minute live walkthrough with a classmate or local shop owner and record their name/role here]*
- **Date & client app used:** *[Pending — Claude.ai / ChatGPT]*
- **What worked well in their words:** *[Pending live session]*
- **Confusion or change requests captured:** *[Pending live session]*

---

## 5. Technical Acceptance Tests (Verified with Real Better Auth + Real Neon Forced RLS)

All 5 technical acceptance tests were executed against the live Worker (`https://learn-mcp-step-21.abddev.workers.dev/mcp`) and real Neon Postgres (`stockroom_app` `NOBYPASSRLS`) using real Better Auth password-authenticated sessions (zero static test tokens):

| # | Acceptance Criterion | Test Performed | Result |
| --- | --- | --- | --- |
| 1 | Show every item below reorder point in an interactive table, and let a clerk queue a reorder draft. | Signed in as `alice@acme.example.com` via Better Auth OAuth → `list_inventory` returned 5 Acme SKUs + `StockTable` widget (`ui://stockroom-inv/stock-table.html`); `add_to_po_draft` → `submit_po_draft` persisted in DO + Neon. | **PASS** (live + Vitest) |
| 2 | Stop a warehouse clerk from approving a PO, and allow only an admin/owner to approve. | Signed in as `bob@acme.example.com` (`staff`) → `approve_purchase_order` returned **HTTP `403 Forbidden`**; `alice@acme.example.com` (`admin`) approved and resumed `PurchaseOrderApprovalWorkflow`. | **PASS** (live + Vitest) |
| 3 | Confirming dock delivery must credit the normalized `inv_stock_movements` ledger automatically. | `confirm_po_delivery` resumed `PurchaseOrderApprovalWorkflow`, inserted a `receipt` row in `inv_stock_movements`, updated computed `on_hand`, and emitted `delivery.received`. | **PASS** (Vitest) |
| 4 | Quote exact supplier agreement lines for damaged cartons, and abstain when no policy exists. | `node scripts/run-retrieval-evals.mjs --live` with real Better Auth sign-in: **8/8 passed** (R01 cited `Pacific Hardware Supplier Agreement (lines 12-18)`; R05, R06, R08 abstained cleanly with 0 citations). | **PASS** (8/8 live) |
| 5 | Prove another company on the same server can never read or write our stock, POs, or contracts. | Real Neon Postgres RLS integration tests (`src/rls.integration.test.ts` as `stockroom_app` with `rolbypassrls = false`) proved `SELECT` without `WHERE` returns only `org_acme` and cross-tenant `INSERT` throws a row-level security violation; live sign-in as `ceo@enterprise.example.com` returned only `ENT-SENS-900` with zero Acme SKUs; `Bearer test_admin` / `Bearer test_enterprise` returned HTTP `401`. | **PASS** (3/3 real Postgres + live) |
