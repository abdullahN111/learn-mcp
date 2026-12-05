# Directory Submission Pack — Stockroom Inventory (`learn-mcp-step-21`)

## 1. Claude Connectors Directory Checklist
- [x] **Name:** Stockroom Inventory
- [x] **Tagline:** AI-native warehouse inventory, low-stock alerts, supplier terms search, and purchase-order approvals inside Claude.
- [x] **Remote Endpoint:** `https://learn-mcp-step-21.abddev.workers.dev/mcp` (Streamable HTTP, stateless `createMcpHandler`).
- [x] **Auth:** OAuth 2.0 Authorization Code + PKCE (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, public DCR).
- [x] **Tool Annotations:** Every tool sets `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` accurately.
- [x] **Destructive & Payment Safety:** `cancel_purchase_order` and large write-offs (≥25 units) require HMAC-sealed form-mode confirmation; `upgrade_plan` leaves chat via URL-mode elicitation to external Stripe Checkout (zero card inputs in chat or `PlanUsage` widget).
- [x] **Portable MCP Apps Widgets:** All 5 `ui://stockroom-inv/*.html` widgets use standard `@modelcontextprotocol/ext-apps` with light/dark theming, zero `window.openai`, and zero external CDNs.

## 2. ChatGPT Plugins Non-Monetization Setting (§5.1)
- OpenAI Plugin Guidelines §5.1 prohibit in-chat monetization flows inside directory builds.
- Deploy `npm run deploy:chatgpt` (`env.chatgpt_directory` sets `CHATGPT_NON_MONETIZED="true"`): `upgrade_plan` returns a polite portal redirect message, and `get_my_plan` hides in-chat upgrade CTAs while preserving all inventory & purchasing features.

## 3. Privacy Policy Summary (Draft)
- Stockroom Inventory stores per-company inventory SKUs, normalized stock movements, suppliers, purchase orders, and supplier-terms passages in Neon Postgres isolated by forced Row-Level Security (`org_id`).
- Authentication records live in Cloudflare D1; short-lived PO drafts and monthly call counters live in tenant-scoped Cloudflare Durable Objects.
- Payment card numbers never touch Stockroom Inventory servers, logs, or AI chat contexts — all checkout happens directly on Stripe's hosted Checkout page.

## 4. Terms of Service Summary (Draft)
- Multi-tenant B2B SaaS billed per company (Free $0/mo, Pro $29/mo, Team $99/mo).
- Companies own 100% of their inventory and supplier records; Stockroom does not train models on customer inventory data.
- Customers are responsible for assigning appropriate staff vs. manager roles inside their organization.

## 5. Reviewer Test Accounts & Screenshot Plan
- **Account 1 (Manager):** Select *Acme Distribution — Warehouse Manager (Admin)* on `/api/auth/oauth2/authorize` (5 SKUs, 2 low-stock, seeded PO `po_acme_seed_01`).
- **Account 2 (Staff):** Select *Acme Distribution — Stockroom Clerk (Staff)* to verify `403` refusal on `approve_purchase_order` and `upgrade_plan`.
- **Account 3 (Isolation Check):** Select *Enterprise Supply Co — VP Operations* to verify complete tenant separation (`ENT-SENS-900` only).
- **Screenshots:** `claude.png` and `gemini.png` showing 3+ distinct screens chosen from intent (`InventoryDashboard`, `StockTable`, `ReorderForm` / `PurchaseOrderCard`, `PlanUsage`).
