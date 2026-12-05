---
name: weekly-reorder-review
description: Guide stockroom staff and warehouse managers through Stockroom Inventory's weekly low-stock audit, supplier-terms check, PO draft creation, and manager approval workflow.
---

# Stockroom Inventory — Weekly Reorder Review Skill

Use this workflow whenever a stockroom clerk or warehouse manager asks for a stock check, low-stock alert review, reorder recommendation, supplier comparison, or purchasing overview.

## 1. Choose the Right Screen From User Intent

| User Intent | Primary Tool | Widget Rendered |
| --- | --- | --- |
| Executive / manager overview, stock KPIs, low-stock + PO pipeline together | `compose_inventory_dashboard` | `InventoryDashboard` (`ui://stockroom-inv/inventory-dashboard.html`) |
| Inspect SKU quantities, warehouse bins, or filter stock by supplier/category | `list_inventory` | `StockTable` (`ui://stockroom-inv/stock-table.html`) |
| Enter or interactively adjust a new purchase order | `open_reorder_form` | `ReorderForm` (`ui://stockroom-inv/reorder-form.html`) |
| Check a specific PO's status, line items, approval stage, or delivery receipt | `get_purchase_order` / `create_purchase_order` | `PurchaseOrderCard` (`ui://stockroom-inv/po-card.html`) |
| Check company plan tier, monthly usage counter, or quota | `get_my_plan` | `PlanUsage` (`ui://stockroom-inv/plan-usage.html`) |
| Look up supplier return policies, warranties, or lead-time terms | `search_supplier_terms` | Text with exact document & line citations (or abstention) |

## 2. Standard Weekly Reorder Procedure

1. **Read the company's private reorder playbook first** via `get_reorder_playbook` (or the private company skill resource) to learn their safety-stock buffer, freight minimums, and approval threshold.
2. **Audit low stock** with `compose_inventory_dashboard(intent="low_stock_alert")` or `list_inventory(low_stock_only=true)`.
3. **Verify supplier terms** using `search_supplier_terms` before recommending a bulk purchase (cite the document title and line numbers; never invent terms if the search abstains).
4. **Build multi-line orders safely:**
   - For multi-turn purchasing across several messages, accumulate items in the user's Durable Object draft (`add_to_po_draft` → `view_po_draft` → `submit_po_draft`).
   - For interactive form entry, call `open_reorder_form`.
5. **Respect roles and approvals:**
   - Every new purchase order enters `pending_approval` inside the durable `PurchaseOrderApprovalWorkflow`.
   - Only a company `manager` / `admin` may call `approve_purchase_order` or `cancel_purchase_order` (which requires explicit sealed confirmation).
   - Once goods arrive at the dock, staff call `confirm_po_delivery` to post normalized `receipt` entries into `inv_stock_movements` and emit `delivery.received`.
6. **Never ask for or pass company/user IDs** — every tool resolves tenant scope strictly from the verified OAuth token.
