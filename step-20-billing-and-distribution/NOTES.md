Live `/mcp` URL: https://learn-mcp-step-20.abddev.workers.dev/mcp

**Done when:** `learn-mcp-step-20` enforces per-company billing plans (`Free`, `Pro`, `Team`) stored in Neon Postgres under forced RLS, creates server-side Stripe test-mode Checkout sessions bound to the signed-in company (`owner`/`admin` only), verifies `Stripe-Signature` HMAC-SHA256 on `POST /webhooks/stripe` with idempotent event-ID deduplication, narrow `SECURITY DEFINER` server-side binding lookup, and out-of-order timestamp protection, meters every metered tool call per company inside a serialized Durable Object (`org:<orgId>`), serves the `get_my_plan` tool and read-only `PlanUsage` widget (`ui://stockroom/plan-usage.html`, zero checkout/card inputs), opens upgrades through URL-mode elicitation (with plain-link fallback) and gates costly Free-plan reports behind sealed form-mode confirmation, passes all 6 billing attack tests + 50 live evals + 7 architecture checks, and includes `DISTRIBUTION.md` for Claude Connectors Directory and ChatGPT Plugins (§5.1 non-monetized build).

**By the end I want to understand:** how to monetize a multi-tenant MCP server without ever trusting client/model claims or Stripe metadata, why Durable Objects prevent concurrent quota-bypass races, why payment flows must leave the chat via URL-mode elicitation rather than embedded forms, and what Claude Connectors Directory and ChatGPT Plugins require before publishing.

## Architecture & Resources

- **Worker:** `learn-mcp-step-20` (`https://learn-mcp-step-20.abddev.workers.dev/mcp`, Webhook: `https://learn-mcp-step-20.abddev.workers.dev/webhooks/stripe`)
- **Three Plans in Neon (`scripts/migrate-step20.js`):**
  - `free` ($0/mo): 50 metered calls/mo, 2 reports/mo, 1 bulk import/mo (max 25 rows) — seeded for `org_acme`
  - `pro` ($29/mo): 2,000 metered calls/mo, 25 reports/mo, 20 bulk imports/mo (max 500 rows)
  - `team` ($99/mo): 15,000 metered calls/mo, 200 reports/mo, 100 bulk imports/mo (max 5,000 rows) — seeded for `org_enterprise`
- **Neon Billing Schema & Forced RLS (`src/billing.ts`, `src/tenant-db.ts`):**
  - `billing_plans` (public reference catalog), `company_subscriptions` (forced RLS on `org_id`), `billing_checkout_sessions` (forced RLS on `org_id`), `stripe_webhook_events` (idempotent `event_id` primary key).
  - Narrow `SECURITY DEFINER` lookup functions (`lookup_checkout_session_binding`, `lookup_org_for_subscription`) allow the webhook handler to resolve ONLY the server-recorded `org_id` for a Stripe session/subscription ID without ever trusting Stripe `metadata.org_id`.
- **Stripe Test-Mode Checkout & Signed Webhook (`src/billing.ts`):**
  - `upgrade_plan` (owner/admin only, live D1 role re-check): accepts only test-mode keys (`sk_test_*` or least-privilege `rk_test_*`), records `session_id -> (org_id, target_plan_id)` in Neon, and returns MCP URL-mode elicitation (`inputRequired.url(...)`) or a plain external Checkout link fallback.
  - `POST /webhooks/stripe`: WebCrypto HMAC-SHA256 `Stripe-Signature` verification with 5-minute replay tolerance, `stripe_webhook_events` deduplication, server-recorded company lookup, and monotonic `event.created >= last_event_created` out-of-order protection.
  - `GET /billing/success` & `GET /billing/cancel`: friendly browser landing pages after external Stripe Checkout.
- **Per-Company Serialized Usage Metering (`src/user-state.ts`):**
  - `companyUsageObjectName(orgId)` = `org:<orgId>` tracks monthly usage (`YYYY-MM`) inside one serialized Cloudflare Durable Object per company (`callConsumeMonthlyUsage` checked before every metered tool call; `get_my_plan` and `upgrade_plan` remain unmetered so locked-out companies can still inspect and upgrade).
- **Read-Only Plan Widget (`widgets/plan-usage.tsx` → `PLAN_USAGE_HTML`, 533.7 KB):**
  - Renders `ui://stockroom/plan-usage.html` with current plan, progress bar, monthly reset date, and role-aware upgrade note — strictly zero payment forms, zero card inputs, zero `window.openai`.
- **Cost Confirmation (`src/index.ts`):**
  - `generate_sales_report` checks whether the report consumes ≥ 10% of the company's monthly plan allowance (e.g., 10/50 = 20% on Free) and requires HMAC-sealed form-mode confirmation (`CONFIRM_COST`) before launching the Workflow.
- **Runtime Billing Checks in Background Work (`src/imports.ts`, `src/workflow.ts`):**
  - Queued bulk imports (`processSingleBatchMessage`) and paused Workflow reports (`verify-starter-authority` & `verify-and-publish-report`) re-check `verifyBillingForBackgroundWork()` right before writing orders or publishing reports; a canceled subscription stops in-flight work cleanly (`status: "refused"`).
- **Directory Packaging (`DISTRIBUTION.md` & `wrangler.jsonc`):**
  - Complete Claude Connectors Directory checklist, privacy policy draft, terms of service draft, reviewer test account plan, screenshot plan, and `env.chatgpt_directory` (`CHATGPT_NON_MONETIZED="true"`) for OpenAI Plugin Guidelines §5.1.
- **Isolated Step 20 Resources:** Queues `learn-mcp-step-20-order-imports` (+ `-dlq`) and `learn-mcp-step-20-events` (+ `-dlq`), Workflow `learn-mcp-step-20-generate-sales-report`, D1 `learn-mcp-auth-db`, Durable Object `UserState`, and CI workflow [`.github/workflows/step-20-ci.yml`](../.github/workflows/step-20-ci.yml).

## Verification & Test Evidence

- **Neon Migration (`node scripts/migrate-step20.js`):** Exited `0` — created `billing_plans`, `company_subscriptions`, `billing_checkout_sessions`, `stripe_webhook_events`, forced RLS policies, and narrow lookup functions.
- **Typecheck (`npm run typecheck`):** `tsc --noEmit` exited `0` (0 errors).
- **Vitest Suite (`npm test`):** **1 test file passed, 19/19 tests passed** (`src/index.test.ts`), including all 15 Step 16–19 tests plus all 4 Step 20 suites proving all 6 required billing attacks:
  1. **Attack 1 (Forged upgrade):** Non-admin (`member`) calling `upgrade_plan` -> `403 Forbidden`; unsigned/invalid `Stripe-Signature` webhook -> `400`; `upgrade_plan` alone never changes plan before signed webhook.
  2. **Attack 2 (Cross-company checkout hijacking):** Signed webhook with spoofed `metadata.org_id = "org_acme"` on a session created for `org_enterprise` updates ONLY `org_enterprise` via server-recorded lookup, leaving `org_acme` untouched.
  3. **Attack 3 (Duplicate & out-of-order webhooks):** Duplicate `event.id` returns `duplicate: true` with no double-apply; older `event.created` (`1500 < 2000`) after a newer downgrade/cancel is ignored (`out_of_order: true`).
  4. **Attack 4 (Concurrent quota race):** 20 parallel tool calls against a 5-call limit serialize inside `UserState` DO `org:<orgId>` — **exactly 5 succeed and 15 fail** with quota exceeded; `org_enterprise`'s counter stays unaffected (`0`).
  5. **Attack 5 (ChatGPT §5.1 non-monetized mode):** `CHATGPT_NON_MONETIZED="true"` disables `upgrade_plan` and omits upgrade CTA from `get_my_plan`.
  6. **Attack 6 (Mid-flight subscription cancellation) + Cost Confirmation:** Canceling `org_acme` via signed `customer.subscription.deleted` refuses both an already-queued CSV import batch (0 orders written) and a paused Workflow sales report at publish time (`status: "refused"`, `published_at: null`); Free-plan `generate_sales_report` requires sealed `CONFIRM_COST` confirmation first; `PlanUsage` widget contains zero card inputs and zero `window.openai`.
- **Automated Evals (Live `/mcp`):**
  - `npm run evals -- --offline --live-tools`: **30/30 passed** (30 live tools).
  - `npm run evals:dashboard -- --offline --live-tools`: **20/20 passed** (30 live tools, 8 live resources).
- **Architecture Gate (`bash scripts/check-architecture.sh`):** **7/7 boundary checks passed** (including RULE-3 confining Stripe secret reads to `src/billing.ts` and `src/security.ts`).
- **Live Cloudflare End-to-End Verification (`https://learn-mcp-step-20.abddev.workers.dev` — 16/16 passed):**
  - **16/16 automated smoke checks passing live:** `/health`, `/ready` (`status: "ready"`, `stripe_test_mode_configured: true`, secret-free), `POST /webhooks/stripe` bad-sig `400`, `/mcp` `401`, Origin guard (evil=`403`, Claude/Gemini=`200`), 30 tools with 0 tenant-ID inputs, live `get_my_plan` (`org_acme` = Free + DO usage + `PlanUsage` widget), live cross-tenant `get_my_plan` (`org_enterprise` = Team), non-admin `upgrade_plan` -> `403`, live admin `upgrade_plan` creating REAL Stripe test-mode Checkout sessions (`cs_test_*` + `https://checkout.stripe.com/...` for both `pro` $29/mo and `team` $99/mo, recorded in Neon `billing_checkout_sessions`), live `compose_sales_dashboard` under DO metering, `Cache-Control: private`, `/billing/success` `200`, `/billing/cancel` `200`, OAuth `sales:admin` scope, and all 6 portable MCP Apps widgets safe.
  - **Live signed webhook + replay proof (`POST /webhooks/stripe` with real `STRIPE_WEBHOOK_SECRET`):**
    - Out-of-window timestamp rejected with `400` (`Stripe-Signature timestamp outside tolerance window`).
    - Valid-signed `ping` event accepted (`200`).
    - Valid-signed Attack 2 probe (`checkout.session.completed` with spoofed `metadata.org_id` and unrecorded `session_id`) safely ignored (`"No server-recorded company binding found for this Stripe object."`), and identical replay deduplicated by Neon `stripe_webhook_events` (`{"received":true,"duplicate":true}`).

## Secret Hygiene & Rotation Notes

- **Secrets uploaded to Cloudflare Workers (`learn-mcp-step-20`):** `DATABASE_URL`, `BETTER_AUTH_SECRET`, `STRIPE_SECRET_KEY` (107-char `sk_test_*`), `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID_PRO` ($29/mo), and `STRIPE_PRICE_ID_TEAM` ($99/mo) — all trimmed/unquoted, zero values logged or committed.
- **Never uploaded / never committed:** `DIRECT_DATABASE_URL` (Neon owner DDL role) stays strictly local in git-ignored `.dev.vars` for migration scripts only. `.dev.vars` is excluded by `.gitignore`; only `.dev.vars.example` is tracked.
- **Redaction boundary:** `src/security.ts` strips runtime secret values and regex patterns for `postgres://`, `Bearer`, JWTs, `sess_*`, `(sk|rk|pk)_(live|test)_*` (including masked `*` fragments), and `whsec_*`.
- **Rotation schedule:**
  1. Rotate `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` whenever rotating test-sandbox credentials or recreating the Stripe webhook endpoint, and keep live keys (`sk_live_*`/`rk_live_*`) blocked in code.
  2. Rotate `BETTER_AUTH_SECRET` and `DATABASE_URL` every 90 days (or immediately on suspected exposure), and never upload `DIRECT_DATABASE_URL` to Cloudflare Workers.

## Dr. Gilsdorf Grading Rounds

| Round | Correctness | Billing Security & Isolation | Distribution & Operational Polish | Key Changes Made |
| --- | --- | --- | --- | --- |
| Round 1 | 9.0 / 10 | 9.1 / 10 | 9.3 / 10 | Caught five real issues during build & live smoke testing: (1) `generate_sales_report` cost-confirmation test checked `confirm_word` instead of `expected_confirm_text`, (2) Workflow cancellation test needed `waitUntilWaiting`/`waitUntilDone` before asserting `refused`, (3) `src/billing.ts` only accepted `sk_test_*` and rejected least-privilege `rk_test_*` keys, (4) raw upstream Stripe 401 JSON echoed a masked key tail back to the caller, and (5) `.dev.vars` initially held a truncated key and placeholder `STRIPE_PRICE_ID_TEAM`. |
| Round 2 | **9.8 / 10** | **9.9 / 10** | **9.8 / 10** | Added `isStripeTestKey()` supporting both `sk_test_*` and `rk_test_*` (still blocking live keys), replaced raw Stripe error echoing with safe structured `type`/`code` diagnostics + masked-key redaction in `src/security.ts`, configured active `sk_test_*` + real sandbox Pro ($29/mo) and Team ($99/mo) Stripe Price IDs in Worker secrets, and verified `19/19` Vitest (all 6 billing attacks), `50/50` live evals, `7/7` architecture checks, live HMAC-SHA256 webhook + Neon deduplication + Attack 2 refusal, and **`16/16` live smoke checks** (including real `cs_test_*` Stripe Checkout sessions). |

## Submission Checklist Status

- [x] The server is deployed to Cloudflare Workers (`https://learn-mcp-step-20.abddev.workers.dev/mcp`) with dedicated D1 `learn-mcp-step-20-auth`, Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `DATABASE_URL` deleted), real Better Auth email+password OAuth (zero `test_*` tokens), TypeScript 7, Zod 4, no `nodejs_compat`, and ChatGPT CORS/`Accept` support
- [x] Stripe runs in test mode only (`sk_test_*` / `rk_test_*` enforced; live keys blocked), and `POST /webhooks/stripe` verifies `Stripe-Signature` HMAC-SHA256 + 5-minute timestamp tolerance
- [x] Billing tests pass: non-admin upgrade refused (`403`), cross-company Checkout session cannot alter another company's plan, duplicate and out-of-order webhooks handled safely, 20 concurrent calls serialize inside `org:<orgId>` DO (exactly 5 pass, 15 blocked), ChatGPT §5.1 non-monetized mode verified, and subscription cancellation stops queued imports and paused Workflow reports
- [x] Upgrade from chat uses URL-mode elicitation (with plain Checkout link fallback), and costly Free-plan `generate_sales_report` asks sealed form-mode confirmation (`CONFIRM_COST`) first
- [x] `DISTRIBUTION.md` has the Claude Connectors Directory checklist, privacy policy draft, terms of service draft, reviewer test account plan, screenshot plan, and ChatGPT §5.1 non-monetization setting
- [x] Tenant isolation: plans and usage limits are per company (Neon forced RLS + `org:<orgId>` Durable Object), and one company's usage never counts against another's
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] `NOTES.md` starts with this step's live `/mcp` URL, includes grading & secret-rotation notes, and ends with the three-line Reflection
- [x] Review diff in GitHub Desktop, commit, update tag `step-20-done`, and push to fork

## Reflection

- **Learned:** Safe MCP monetization combines five server-side controls working together: Neon forced-RLS plan tables, server-recorded Checkout session bindings queried via narrow `SECURITY DEFINER` lookups (never trusting Stripe metadata), HMAC-verified idempotent/monotonic webhooks, a per-company Durable Object (`org:<orgId>`) that eliminates concurrent quota races, and URL-mode elicitation so payment credentials never touch the chat or widget.
- **Hard:** Live verification surfaced two subtle real-world bugs that unit tests alone did not hit: rejecting least-privilege Stripe `rk_test_*` restricted keys and echoing Stripe's upstream 401 error text containing a masked key suffix. Expanding `isStripeTestKey()`, replacing raw upstream Stripe bodies with structured safe messages, and verifying HMAC-SHA256 webhook signatures + Attack 2 + replay deduplication live against Cloudflare and Neon closed both gaps cleanly.
- **Next on my own:** After capturing `claude.png` and `gemini.png` in Step 20 (showing `PlanUsage`, usage metering, and the live Stripe test-mode upgrade), Also in `chatgpt.png` I have accidently named the server step-21 but the server step is 20, now I will design and build Step 21's capstone — Stockroom Inventory — combining the required core architecture with justified extras into a complete, client-ready MCP App.
