# Distribution & Directory Submission Package — Stockroom (`learn-mcp-step-20`)

Prepared for listing Stockroom's remote MCP App in **Claude's Connectors Directory** and **OpenAI's ChatGPT Plugin Directory** (custom MCP server). *(Note: this is a complete submission-ready package for bootcamp Step 20; live public submission requires replacing test-mode Stripe keys and bootcamp demo accounts with production credentials.)*

---

## 1. Distribution Model Decision: Public Directory vs. Custom Connector

| Scenario | Recommended Distribution | Why |
| --- | --- | --- |
| **SMB / Self-Serve Customers (Free / Pro / Team)** | **Public Listing** (Claude Connectors Directory + ChatGPT Plugin Directory) | Discovery inside Claude and ChatGPT, verified directory badge, OAuth onboarding in 2 clicks. |
| **Enterprise / Dedicated Neon Database Clients** | **Private Custom Connector URL** (`mcp.<client>.stockroom.app/mcp`) | Enterprise SSO (OIDC/SAML), dedicated Neon database, custom IP/Origin allow-list, private invoicing. |

---

## 2. Claude Connectors Directory Checklist (Anthropic Review Criteria & `build-mcp-app` Checklist)

| Area | Requirement | Stockroom Status | Evidence |
| --- | --- | --- | --- |
| **Auth** | OAuth 2.1 (PKCE S256 + DCR / CIMD); no static bearer tokens | **PASS** | `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/api/auth/oauth2/register`, `/authorize`, `/token` |
| **Tool annotations** | Every tool sets `annotations.title` + `readOnlyHint` / `destructiveHint` | **PASS** | All 30 tools declare `annotations` and `TOOL_POLICIES` |
| **Tool names** | ≤ 64 characters, snake_case | **PASS** | Longest name is `configure_event_subscription` (28 chars) |
| **Widget layout** | Inline height ≤ 500px, no nested scroll traps, ≥ 44pt targets, WCAG-AA contrast | **PASS** | All 6 widgets (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`, `SalesDashboard`, `PlanUsage`) use compact responsive CSS |
| **Theming** | `html, body { background: transparent }`, `<meta name="color-scheme" content="light dark">`, `applyHostStyleVariables` | **PASS** | Verified in `scripts/build-widgets.mjs` & `widgets/shared.ts` |
| **External links** | Use `app.openLink`; declare allowed origins (`https://checkout.stripe.com`) | **PASS** | `PlanUsage` uses `app.openLink({ url })`; zero checkout form inside widgets |
| **No checkout inside chat/widgets** | Payment happens strictly on Stripe's hosted Checkout URL outside chat | **PASS** | URL-mode elicitation + `app.openLink` to `https://checkout.stripe.com` |
| **Privacy, Security & Reliability** | HTTPS only, Origin guard, forced RLS, rate limits, `/health` + `/ready`, structured logs | **PASS** | `SECURITY.md`, `OBSERVABILITY.md`, `ARCHITECTURE.md`, `scripts/smoke-test.mjs` |
| **Screenshots** | 3–5 PNGs, ≥ 1000px wide, cropped to app response only (no prompt text) | **READY** | Capture plan below |

---

## 3. OpenAI ChatGPT Plugin Directory & Non-Monetization Setting (§5.1 Compliance)

Per **OpenAI Plugin Guidelines, Section 5.1 (Commerce and Monetization)**, a publicly listed ChatGPT plugin may **not** display pricing tiers, promote paid upgrades, or include Stripe Checkout links inside tool outputs or widgets.

### Implemented Non-Monetization Configuration (`wrangler.jsonc` → `env.chatgpt_directory`)

```jsonc
"env": {
  "chatgpt_directory": {
    "name": "learn-mcp-step-20-chatgpt",
    "vars": {
      "APP_ENV": "production",
      "SERVER_VERSION": "1.20.0",
      "CHATGPT_NON_MONETIZED": "true"
    }
  }
}
```

When `CHATGPT_NON_MONETIZED === "true"`:
1. **Limits stay strictly enforced server-side:** The company's monthly call counter (`org:<orgId>` DO) and plan limits in Neon still protect Cloudflare & Neon costs.
2. **All monetization UI & links are suppressed:**
   - `get_my_plan` returns `monetization_enabled: false`, omits `upgrade_url` and pricing text, and hides upgrade buttons in the `PlanUsage` widget.
   - Monthly limit errors omit upgrade links and pricing promotion, returning only: `"Monthly usage limit reached for your organization (50/50 calls this month). Usage resets on <date>. Contact your workspace administrator for account changes."`
   - `upgrade_plan` returns a clean refusal explaining that in-chat upgrades are disabled on the ChatGPT directory listing.
   - Users manage their billing independently on Stockroom's web portal (`https://stockroom.example.com/billing`) outside ChatGPT.

---

## 4. Draft Privacy Policy (`https://stockroom.example.com/privacy`)

**Effective Date:** December 2026 · **Controller:** Stockroom Back-Office Software Inc.

1. **Data We Process:** When you connect Stockroom to Claude, ChatGPT, or Gemini via OAuth, we process your organization ID, user ID, role, sales orders, customer/product catalog records, sales policies, and operational audit/telemetry logs (`request_id`, `tool`, `duration_ms`, `outcome`).
2. **How Data Is Isolated:** Every business record carries `org_id` and is protected by PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`) in Neon, company-scoped Durable Objects (`org:<orgId>`), and private HTTP caching (`Cache-Control: private, no-store`). One company's data is never shared with or visible to another company.
3. **Payment Data:** Stockroom **never** collects, logs, or stores credit card numbers. All payments are processed directly by **Stripe** on Stripe's hosted Checkout pages outside the AI chat. We store only Stripe session/subscription IDs and plan status (`free`, `pro`, `team`).
4. **AI Model Training:** Stockroom does not use customer sales records to train AI models.
5. **Retention & Deletion:** Draft orders expire automatically after 24 hours. Audit logs are retained for 90 days. Organization admins may request full tenant export or deletion via `privacy@stockroom.example.com`.

---

## 5. Draft Terms of Service (`https://stockroom.example.com/terms`)

1. **Service Scope:** Stockroom provides a remote MCP server and interactive widgets for sales analytics, order management, bulk CSV imports, and reporting.
2. **Plans & Usage Limits:** Usage is metered per company per UTC calendar month (`Free`: 50 calls/mo; `Pro`: 2,000 calls/mo; `Team`: 15,000 calls/mo). Only verified company owners or admins may upgrade or cancel a subscription.
3. **Cancellation & Background Work:** Subscriptions renew monthly via Stripe and may be canceled at any time. Upon cancellation webhook confirmation, queued or paused background imports and reports stop at their next runtime check and the company reverts to the Free plan.
4. **Acceptable Use:** Customers may not attempt to bypass tenant isolation, probe internal networks via webhook URLs, or exceed published rate limits (`120 reads/min`, `20 writes/min` per user).
5. **Availability & Liability:** Provided on an "as-is" commercial basis during beta; support inquiries go to `support@stockroom.example.com`.

---

## 6. Reviewer Test Account Plan (For Anthropic & OpenAI Directory Reviewers)

| Account | Role | Company (`org_id`) | Initial Plan | Purpose for Reviewer |
| --- | --- | --- | --- | --- |
| **Admin (Acme Corp)** | `admin` | `org_acme` | `Free` (50 calls/mo) | Test OAuth sign-in, `get_my_plan` (`PlanUsage` widget), `compose_sales_dashboard`, `get_sales_forecast`, hitting usage limit, and test-mode `upgrade_plan` URL-mode elicitation |
| **Member (Acme Corp)** | `member` | `org_acme` | `Free` | Verify non-admin cannot call `upgrade_plan` or `cancel_order` (`403`) |
| **Enterprise CEO** | `admin` | `org_enterprise` | `Team` (15,000 calls/mo) | Verify strict cross-tenant isolation (sees zero `org_acme` orders, usage, or audit logs) |

- **MCP Endpoint:** `https://learn-mcp-step-20.abddev.workers.dev/mcp`
- **Allowed External Link URI (Claude Directory):** `https://checkout.stripe.com`
- **Stripe Test Card (test mode only):** `4242 4242 4242 4242`, any future expiry, any 3-digit CVC.

---

## 7. Required Directory Screenshots Plan

Capture 4 crisp PNG screenshots (≥ 1000px wide, cropped strictly to the widget/response area with no prompt text in frame):
1. `01-sales-dashboard.png` — Intent-driven `SalesDashboard` widget (`compose_sales_dashboard`).
2. `02-sales-forecast.png` — 3-Month Sales Forecast view (`get_sales_forecast`).
3. `03-plan-usage.png` — `PlanUsage` widget (`get_my_plan`) showing plan tier, monthly usage bar, and external Stripe link (non-monetized variant without link for ChatGPT).
4. `04-order-form.png` — Interactive `OrderForm` widget (`open_order_form`).

---

## 8. What Is Still Missing Before a Real Public Directory Submission

Before submitting Stockroom publicly to Anthropic or OpenAI (beyond this bootcamp step):
1. Attach a verified **custom domain** (`https://mcp.stockroom.app/mcp`) with DNS + TLS on Cloudflare instead of `*.workers.dev`.
2. Replace bootcamp demo OAuth buttons and static `test_*` tokens with production email/password + enterprise SSO (`@better-auth/sso`).
3. Publish the Privacy Policy and Terms of Service at live HTTPS URLs on the custom domain and register a real support inbox.
4. Switch Stripe from test mode (`sk_test_*`) to live mode (`sk_live_*`) with live webhook signing secret and tax/invoice settings.
5. Capture the 4 final ≥ 1000px cropped production screenshots and deploy the `chatgpt_directory` (`CHATGPT_NON_MONETIZED=true`) environment for OpenAI's review.
