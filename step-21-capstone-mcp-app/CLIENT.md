# Client Validation & Handover — Stockroom Inventory (`CLIENT.md`)

**Client Profile:** *Harborline Hardware & Supply* (simulated SMB distributor discovery partner; 14 employees, 1 warehouse, ~450 active SKUs across fasteners, packaging, and barcode/POS supplies).

---

## 1. Discovery Notes (30-Minute Operations Interview)

- **How they track stock today:** Two shared Excel spreadsheets ("Master Stock.xlsx" and "Open POs.xlsx") updated at the end of each shift by warehouse clerks, plus supplier PDFs buried in Outlook folders.
- **Top 3 pain points:**
  1. *Silent stockouts on fast-moving consumables* (thermal shipping labels & corrugated mailers) because nobody checks reorder points until a packer grabs the last roll.
  2. *Slow PO approvals & lost receiving updates:* Clerks email the warehouse manager to approve a PO, wait two days, and forget to update stock when pallets arrive at the dock.
  3. *Unclear supplier return/warranty rules:* Clerks waste 20+ minutes digging through old emails when a shipment arrives with crushed cartons or a broken scanner.
- **Non-negotiables from the owner:**
  - *"My warehouse clerks should be able to count stock and draft orders, but NEVER approve a PO or cancel one without me."*
  - *"Our staff already live in Claude and Gemini — don't make them learn another cluttered ERP dashboard."*
  - *"Never let another company's pricing or vendor agreements mix with ours."*

---

## 2. One-Page Proposal

### In Scope (Delivered in v2.0)
- **Normalized 3NF Inventory Ledger (Neon Postgres + Forced RLS):** Suppliers, SKUs, immutable `inv_stock_movements` ledger, Purchase Orders + line items, and low-stock alerts (`stock.low`).
- **4 Intent-Driven Interactive Screens in Chat:** `InventoryDashboard` (executive KPIs & low-stock queue), `StockTable` (filterable bins + one-click PO draft), `ReorderForm` (live supplier-filtered PO creation), and `PurchaseOrderCard` (approval & dock delivery tracker), plus read-only `PlanUsage`.
- **Durable PO Approval & Delivery Workflow (Cloudflare Workflows):** Staff submit PO → pauses for Manager live-role-verified approval → sends to supplier (`po.approved`) → pauses for dock receipt → posts normalized `receipt` entries to the stock ledger (`delivery.received`).
- **Grounded Supplier Terms Search:** Natural-language Q&A over supplier return/warranty agreements citing exact document titles & line numbers, or explicitly abstaining when undocumented.
- **Operational Extras:** Multi-turn DO PO Draft Builder, Queues Bulk CSV cycle-count importer, private per-company Reorder Playbook Skill, and self-serve Stripe test-mode plans.

### Out of Scope (Deferred to Phase 2)
- Direct EDI/AS2 automated transmission to supplier ERP portals (POs currently emit `po.approved` webhook/outbox events for email or Zapier dispatch).
- Multi-warehouse bin-to-bin transfer orders (v2.0 covers single-warehouse bin tracking per company).
- Enterprise SAML SSO and dedicated single-tenant Neon databases (available on custom Enterprise contracts).

---

## 3. Pricing & Unit Economics (Cloudflare + Neon Costs Behind the Price)

| Tier | Monthly Price | Included Quota | Target Customer | Est. Infrastructure Cost / Company / Mo | Gross Margin |
| --- | --- | --- | --- | --- | --- |
| **Free (Trial)** | **$0 / mo** | 50 metered calls, 25 CSV rows/import | Evaluation / solo owner | ~$0.05 (Workers Free/Paid shared slice + Neon shared RLS rows) | Lead gen |
| **Pro (Recommended for SMB)** | **$29 / mo** | 2,000 metered calls, 500 CSV rows/import | Small distributor (3–10 staff) | **~$0.65 / mo** (Workers + DO ~$0.25, Queues/Workflows ~$0.15, Neon shared compute share ~$0.25) | **~97.7%** |
| **Team (Multi-Shift Warehouse)** | **$99 / mo** | 15,000 metered calls, 5,000 CSV rows/import | Growing distributor (10–40 staff) | **~$2.40 / mo** (Workers + DO ~$0.90, Queues/Workflows ~$0.60, Neon compute share ~$0.90) | **~97.6%** |

*Rationale:* Pricing **Pro at $29/mo** and **Team at $99/mo** undercuts legacy inventory ERPs ($299–$600/mo) by 5–10× while leaving >97% software gross margin above Cloudflare Workers ($5/mo base) and Neon Launch (~$19/mo shared across dozens of RLS-isolated SMB tenants).

---

## 4. Live Demo Feedback

- **What clicked immediately:** Asking *"What is running low and what are our supplier return rules for crushed boxes?"* rendered the composable `InventoryDashboard` with low-stock SKUs AND cited `Pacific Hardware Supplier Agreement (lines 12-18)` side by side in one turn.
- **Feedback incorporated during build:**
  1. Warehouse manager requested explicit confirmation before any large damage write-off so a clerk's typo (`-30` instead of `-3`) cannot silently wipe stock → added HMAC-sealed `CONFIRM_WRITEOFF` gate for negative adjustments ≥ 25 units.
  2. Clerks requested adding multiple low-stock items to a PO across several chat messages before submitting → wired per-user Durable Object PO Draft (`add_to_po_draft` → `submit_po_draft`) directly into the `StockTable` widget's **+ Draft** button.

---

## 5. Client Acceptance Tests (In Their Words)

| # | Acceptance Criterion (Client's Words) | Test Performed | Result |
| --- | --- | --- | --- |
| 1 | *"Show me every item below reorder point in a table, and let my clerk queue a reorder draft with one click."* | Called `list_inventory(low_stock_only=true)` (`StockTable` widget) + `add_to_po_draft` → `submit_po_draft` | **PASS** |
| 2 | *"Stop my warehouse clerk from approving their own purchase order, and let only me approve it."* | Clerk (`test_staff`) calling `approve_purchase_order` → `403 Forbidden`; Manager (`test_admin`) approves → PO moves to `sent` & emits `po.approved` | **PASS** |
| 3 | *"When the delivery truck arrives, confirming receipt must automatically add the units to on-hand stock."* | `confirm_po_delivery` resumed `PurchaseOrderApprovalWorkflow` → inserted `receipt` row in `inv_stock_movements` (`SKU-SCAN-100` rose from `7` to `17`) & emitted `delivery.received` | **PASS** |
| 4 | *"When I ask about damaged pallet returns, quote the exact supplier agreement — and if we don't have a policy on file, say so instead of guessing."* | `search_supplier_terms("crushed cartons credit")` cited `Pacific Hardware Supplier Agreement (lines 12-18)`; undocumented query abstained cleanly (`abstained: true`) | **PASS** |
| 5 | *"Prove another company on the same server can never see our stock, POs, or vendor contracts."* | Signed in as `org_enterprise` vs `org_acme`: zero SKU overlap, cross-company `get_purchase_order` refused, cross-company `search_supplier_terms` abstained (`0` hits) | **PASS** |
