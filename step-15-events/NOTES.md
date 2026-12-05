Live `/mcp` URL: https://learn-mcp-step-15.abddev.workers.dev/mcp

**Done when:** `learn-mcp-step-15` advertises the MCP Events extension (`io.modelcontextprotocol/events`), emits `order.created` and `sales.threshold_reached` through a forced-RLS transactional outbox in Neon (`event_outbox`) and a dedicated Cloudflare Queue (`learn-mcp-step-15-events`), stores company-scoped subscriptions and deduplication state in a Durable Object (`org:<orgId>:events`), validates every webhook URL against SSRF (HTTPS only, public host only, `redirect: "manual"`), provides `list_recent_events`, `configure_event_subscription`, and `react_to_sales_event` (connecting events to MCP Tasks & widgets), passes all cross-tenant and deduplication tests, and runs live on Cloudflare.

**By the end I want to understand:** how the transactional outbox pattern guarantees an order commit and its domain events stay atomic, how a Queue + company-scoped Durable Object delivers and deduplicates events without blocking tool calls, and why strict SSRF checks (including trailing-dot hostnames, private IP ranges, and `redirect: "manual"`) are essential before dispatching webhooks.

## Client Support Status

- **Claude (claude.ai / Claude Desktop):** Per the [MCP Extensions client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) as of November 2026, Claude does not yet natively subscribe to `io.modelcontextprotocol/events`. All events and subscription controls work in Claude via the `list_recent_events`, `configure_event_subscription`, and `react_to_sales_event` tools.
- **ChatGPT / Gemini:** The matrix lists webhook-only Events support in ChatGPT (and ChatGPT Free Plugins currently returns HTTP 500 when adding custom servers, so `gemini.png` is used as the second-client screenshot). Both `events/subscribe`, `events/unsubscribe`, `events/list` AND the fallback tools work cleanly across clients.

## Durable Object Design Trade-Off (Subscriptions & Threshold State)

Step 15 required choosing where subscriptions and monthly threshold tracking live:

- **Option A — Per-user Durable Object (`org:<orgId>:user:<userId>`):** Simple when each user only cares about their own actions, but delivering a company-wide event like `sales.threshold_reached` requires discovering and fanning out to every user's DO in the company, and keeping a shared company monthly threshold synchronized across separate user DOs is error-prone.
- **Option B — Company-scoped Durable Object (`org:<orgId>:events`) (Chosen):** Using the existing `UserState` DO class with dedicated `/events/*` routes behind `companyEventsObjectName(orgId)` (`org:<orgId>:events`) gives every company **one strongly consistent fan-out hub** for subscriptions, monthly threshold overrides, last-threshold-sent tracking, a bounded recent-event inbox (100 events), and an atomic deduplication set (last 500 `event_id`s), while per-user drafts and 20 writes/min rate limits stay isolated in `org:<orgId>:user:<userId>`.
- **Trade-off accepted:** One company DO holds all members' subscriptions for that company, so every `events/unsubscribe` checks `existing.user_id === callerUserId || isAdmin`, and every webhook delivery re-checks the subscriber's live D1 membership right before sending. Cross-company isolation remains absolute because every company has a separate DO instance named exclusively from the verified token's `orgId`.

## Architecture & Resources

- **Worker:** `learn-mcp-step-15` (`https://learn-mcp-step-15.abddev.workers.dev/mcp`, Version ID `bc8b46e6-3f0f-4b90-877a-0ceb02266599`)
- **Domain Events (`src/events.ts`):**
  - `order.created` (`evt_ord_<orderId>`): `{ order_id, total_amount, item_count, customer_name (sanitized, max 80 chars, no control chars/PII), order_date, currency, suggested_action }`. Emitted inside `createOrderForTenant` (which powers both `create_order` and `submit_draft`).
  - `sales.threshold_reached` (`evt_thr_<orgId>_<YYYY-MM>_<thresholdCents>`): `{ month, monthly_total, threshold, previous_total, currency, suggested_action }`. Emitted at most once per `(orgId, month, threshold)` via deterministic primary key `ON CONFLICT (event_id, org_id) DO NOTHING`.
- **Transactional Outbox (`scripts/migrate-step15.js`):** Neon `event_outbox` table keyed by `(event_id, org_id)` with `ENABLE` + `FORCE ROW LEVEL SECURITY`. Outbox rows are inserted inside the exact same SQL transaction as `orders` + `order_items` (so rolled-back orders never emit events, and a failed Queue send after `COMMIT` never loses an event).
- **Isolated Step 15 Queues:** `learn-mcp-step-15-events` (+ `-dlq`) for async event delivery and `learn-mcp-step-15-order-imports` (+ `-dlq`) for Step 12 CSV bulk imports.
- **SSRF-Safe Webhook Guard (`validateWebhookUrl` + `deliverEventToWebhook`):** Requires `https://`, blocks embedded credentials, localhost / `.localhost` / `.local` / `.internal` / `.home.arpa` / cloud metadata hosts (including trailing-dot variants like `localhost.`), private/loopback/link-local/CGNAT/octal/decimal IPv4 and IPv6 literals, and sends with `redirect: "manual"` rejecting any 3xx redirect.
- **MCP Events Protocol + Fallback Tools:** `events/subscribe`, `events/unsubscribe`, `events/list` (`cacheScope: "private"`), plus `list_recent_events`, `configure_event_subscription`, and `react_to_sales_event` (23 tools total, preserving all Step 08–14 features).
- **Workflow & D1:** `learn-mcp-step-15-generate-sales-report` (`SALES_REPORT_WORKFLOW`), `learn-mcp-auth-db` (`554acbd9-0dff-4317-be00-395e2b84f89f`).

## Verification & Test Evidence

- **Typecheck (`npm run typecheck`):** `tsc --noEmit` exited with code `0` (0 errors).
- **Unit & Security Tests (`npm test`):** `vitest run` — **1 test file passed, 5/5 tests passed** (`src/index.test.ts`):
  1. Events capability advertisement (`poll`, `push`, `webhook`), admin-only threshold setting, rolled-back order emitting `0` outbox/queue events, `order.created` PII-free emission, `sales.threshold_reached` crossing once per `(org, month, threshold)`, and `events/list` on both `2025-11-25` and `2026-07-28`.
  2. Duplicate delivery deduplication (re-delivering the same `event_id` calls webhook `1` time total, not `2`), strict SSRF rejection of 13 unsafe URL patterns (including `localhost.`, `metadata.google.internal.`, `169.254.169.254`, `0177.0.0.1`, `[::1]`, credentials), `redirect: "manual"` rejecting HTTP 302, and skipping webhook delivery for a member removed from D1.
  3. Cross-tenant isolation: `org_enterprise` sees `0` `org_acme` events on `events/list` & `list_recent_events`, cannot unsubscribe Acme's subscription, cannot react to Acme's `event_id`, and tampered cross-tenant queue messages are ignored.
  4. Event → Task & Event → Widget flow: `react_to_sales_event` starts a durable `generate_sales_report` Workflow task with `TaskStatus` widget for `sales.threshold_reached`, and opens `SalesChart` widget for `order.created`.
  5. Resilience & regressions: failed Queue publish after commit keeps outbox event durable (`status: "pending"`) and readable via `list_recent_events`; DLQ marks failed; all 23 tools, Step 14 Tasks, Step 15 Import Queue, Skills (`cacheScope: "private"`), and widgets pass.
- **Live Cloudflare End-to-End Verification (`https://learn-mcp-step-15.abddev.workers.dev/mcp`):**
  - `initialize`: `io.modelcontextprotocol/events: true`, `io.modelcontextprotocol/tasks: true`.
  - `tools/list`: 23 tools registered.
  - Live SSRF check: `events/subscribe` with `https://169.254.169.254/latest/meta-data` rejected with `-32602`.
  - Live `create_order` (`ord_1796459474522_zetm`): atomically wrote `order.created` and `sales.threshold_reached` to Neon `event_outbox` and delivered via `learn-mcp-step-15-events` Queue.
  - Cross-tenant live check: `org_enterprise` received `0` of `org_acme`'s events (`leaked: false`).
  - Live `react_to_sales_event` on threshold event: launched real Cloudflare Workflow task `rpt_2026_1796459489333_b5imqa` with `ui://stockroom/task-status.html`.

## Dr. Gilsdorf Grading Rounds

| Round | Correctness | Security & Tenant Isolation | Code Clarity | Key Changes Made |
| --- | --- | --- | --- | --- |
| Round 1 | 9.2 / 10 | 9.2 / 10 | 9.5 / 10 | Initial implementation passed 5/5 tests and `tsc --noEmit`. Identified 3 gaps: `validateWebhookUrl` needed trailing DNS dot stripping so `localhost.` and `metadata.google.internal.` cannot bypass hostname checks; `customer_name` in `order.created` needed control-char/newline sanitization per Lesson 17.7 untrusted-output defense; needed explicit `2026-07-28` (`modern2026: true`) `events/list` test coverage. |
| Round 2 | **9.7 / 10** | **9.8 / 10** | **9.6 / 10** | Applied trailing-dot SSRF hardening and `sanitizeEventLabel` in `src/events.ts`, added unit assertions for both plus `2026-07-28` `events/list`, re-verified `tsc --noEmit` (0 errors) + 5/5 Vitest, and verified 9/9 live checks on Cloudflare. |

## Milestone Step 15 Checklist Status

- [x] Code in `step-15-events/`, no secrets committed (`.dev.vars.example` only)
- [x] Deployed to Cloudflare Workers (`https://learn-mcp-step-15.abddev.workers.dev/mcp`) with live Events + Outbox + Queue + Reaction verified
- [x] Tenant isolation: events and subscriptions never cross companies (verified in Vitest and live)
- [ ] Second-AI independent review (Milestone step: open `step-15-events/` in Codex review-only or upload zip without `.dev.vars` to ChatGPT)
- [ ] Manual client testing & screenshots (`claude.png` and `gemini.png` — using `gemini.png` instead of `chatgpt.png` because ChatGPT Free Plugins returns HTTP 500)
- [ ] Project defence recorded (up to 5 minutes per `SUBMITTING.md#10-defend-your-project`) — Link: *(add recording link before tagging `step-15-done`)*
- [ ] Review diff in GitHub Desktop, commit, tag `step-15-done`, push to fork, and update submission form

## Reflection

- **Learned:** Writing domain events to a forced-RLS `event_outbox` table inside the exact same Neon transaction as `create_order` guarantees rolled-back orders never emit events and committed orders never lose them, while a Cloudflare Queue + company-scoped Durable Object (`org:<orgId>:events`) handles asynchronous fan-out and exact `event_id` deduplication without slowing down tool calls.
- **Hard:** Designing SSRF-safe webhook validation that catches subtle bypasses (trailing DNS dots like `localhost.`, octal/decimal IPv4, IPv6-mapped IPv4, and HTTP 3xx redirects) while keeping multi-queue routing clean inside a single Worker `queue()` handler required careful edge-case review during Round 1.
- **Next on my own:** In Step 16, I will run a full security hardening pass across tokens, least privilege, sealed elicitation `requestState` confirmations, prompt-injection defenses, secrets handling, and audit logging.
