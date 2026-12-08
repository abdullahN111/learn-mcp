https://learn-mcp-step-11.abddev.workers.dev/mcp

Done when `learn-mcp-step-11` is deployed on Cloudflare Workers with a `UserState` Durable Object (`new_sqlite_classes`) keyed by verified `org:<orgId>:user:<userId>`, supporting multi-call draft orders (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` saving to Neon and clearing only after commit), an exact 20 writes/minute per-user sliding-window rate limit enforced on every write tool, a 24-hour inactivity cleanup alarm, all Step 08–10 tools/widgets/skills intact, and all concurrency, alarm, and cross-tenant tests passing.

By the end I want to understand how a stateless `/mcp` handler delegates strongly consistent per-user state (draft orders, exact sliding-window rate limits, and 24-hour cleanup alarms) to Cloudflare Durable Objects named strictly from verified `(orgId, userId)`.

# Step 11 Notes: Per-User State with Durable Objects

## Live Endpoints
- **MCP Server URL:** `https://learn-mcp-step-11.abddev.workers.dev/mcp`
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-11.abddev.workers.dev/.well-known/oauth-protected-resource`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-11.abddev.workers.dev/.well-known/oauth-authorization-server`

## What We Built
- **Stateless `/mcp` Handler + Stateful `UserState` Durable Object (`src/user-state.ts`, `wrangler.jsonc`):**
  - `/mcp` remains completely stateless via `createMcpHandler` (unlike the deprecated `McpAgent` pattern that pinned one Durable Object per MCP session). Application state lives behind the verified `(orgId, userId)` handle inside the `UserState` Durable Object (`new_sqlite_classes` migration `v1`, binding `USER_STATE`).
  - **Tenant-Scoped Object Naming (`tenantObjectName`):** Every stub is resolved with `org:<orgId>:user:<userId>` from the verified Bearer token—never from tool input—so two users with the exact same `userId` in different companies never share a Durable Object.
- **Multi-Call Draft Order Tools (`src/index.ts`):**
  - `add_to_draft`: merges line items (by `product_id` + `unit_price`, capped at 100 distinct items), updates `customer_id` / `notes`, and sets/refreshes a 24-hour cleanup alarm.
  - `view_draft`: read-only inspection of the current draft, estimated USD total, and expiration timestamp (does not consume write quota).
  - `clear_draft`: deletes the draft and cancels its alarm.
  - `submit_draft`: validates the draft, verifies both `customer_id` and every `product_id` belong to `tenant.orgId` in Neon inside a transactional RLS block (`BEGIN; SELECT set_config('app.tenant_id', $1, true); ... COMMIT;`), and clears the draft **only after Neon commits** (preserving the draft on any error).
- **Exact Per-User Write Rate Limit (`20 writes / minute`):**
  - Checked at the start of every write tool (`add_to_draft`, `clear_draft`, `submit_draft`, `create_order`, `update_company_playbook`, `add_policy_document`).
  - Serialized inside `UserState` so even 25 truly simultaneous requests cannot slip past the 20/min cap; returns a clear, recoverable error with `retryAfterSeconds` and `resetAt`.
- **24-Hour Stale Draft Alarm (`UserState.alarm()`):**
  - When no requests arrive, Cloudflare hibernates/evicts the Durable Object from memory (zero idle compute cost) while keeping its storage and alarm persisted on disk. At the 24-hour mark, Cloudflare wakes the object, runs `alarm()`, and deletes the stale draft (or re-arms if a newer edit moved `updated_at` forward).
- **Where to View in Cloudflare Dashboard:**
  - Go to **Cloudflare Dashboard → Compute (Workers) → Workers & Pages → `learn-mcp-step-11` → Bindings / Durable Objects** (or **Durable Objects → `UserState`** in the left sidebar) to inspect active namespaces, request counts, storage, and alarm invocations.

## Dr. Gilsdorf Method — Grading & Checklist Audit

### Round 1 → Round 2 Improvements
- **Round 1 grades:** Correctness `9.2/10`, Security & Tenant Isolation `9.3/10`, Code Clarity `9.4/10`.
- **Fixes applied in Round 2 before re-testing & deploying:**
  1. Added `MAX_DRAFT_ITEMS = 100` cap inside `UserState.addToDraft()` to prevent unbounded Durable Object storage growth.
  2. Added `parseDoJson()` HTTP error handling in `src/user-state.ts` so non-2xx Durable Object responses surface clear recoverable messages instead of opaque JSON parse errors.
  3. Added per-tenant `products` validation (`WHERE org_id = $1 AND product_id = ANY($2::text[])`) inside `createOrderForTenant()` so drafts or direct `create_order` calls cannot reference another company's or non-existent `product_id`.
  4. Added Vitest coverage confirming all write tools (`add_to_draft`, `create_order`, `clear_draft`) share the same 20/min budget and that the sliding window refills cleanly after 60 seconds.

### Final Grades (Round 2)
| Area | Grade | Evidence |
| --- | --- | --- |
| **Correctness** | **9.7 / 10** | `tsc --noEmit` passed (0 errors); `npm test` passed **6/6** tests in `src/index.test.ts` (multi-call draft build + merge, Neon failure preserving draft, 25 simultaneous `Promise.all` calls allowing exactly 20 and blocking 5, shared budget across write tools + 60s refill, 24h alarm cleanup & cancellation, Step 08–10 regressions); **11/11** live checks passed on `https://learn-mcp-step-11.abddev.workers.dev/mcp`. |
| **Security & Tenant Isolation** | **9.7 / 10** | `tenantObjectName` derives `org:<orgId>:user:<userId>` solely from verified token context; tested identical `userId` across `org_acme` and `org_enterprise` creating two separate DOs; live `submit_draft` with cross-tenant customer (`cust_ent_apex` as `org_acme`) rejected by Neon RLS and preserved draft; `products` ownership validated under RLS; Step 10 private skills caching & OAuth XSS/D1 checks intact. |
| **Code Clarity** | **9.6 / 10** | Dedicated `src/user-state.ts` cleanly isolates DO storage, serialization mutex, sliding-window rate limiter, alarm handler, and typed RPC helpers from `src/index.ts`; comments explain *why* for stateless `/mcp` vs. `UserState`, serialization, and clear-after-commit semantics. |

### Submission Checklist Status (Pass/Fail)
- [x] Code in `step-11-durable-objects/`, no secrets tracked (`.dev.vars` git-ignored, `.dev.vars.example` present)
- [x] Deployed to Cloudflare Workers (`https://learn-mcp-step-11.abddev.workers.dev/mcp`) with `USER_STATE` Durable Object (`new_sqlite_classes`) + `DATABASE_URL` and `BETTER_AUTH_SECRET` secrets uploaded
- [x] Tenant isolation verified in automated tests and live Worker (`org:<orgId>:user:<userId>`, cross-tenant submit rejected, Step 08–10 suites pass)
- [x] `NOTES.md` starts with live `/mcp` URL and ends with Reflection
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] Review diff in GitHub Desktop, commit, tag `step-11-done`, push to fork, and update submission form

## Prompts to Test in Claude.ai & ChatGPT
1. **Multi-Message Draft Order & Submit (Sign in as Admin — Acme Corp):**
   - Message 1: `"Start a draft order for customer cust_acme_northwind with 2 Wireless Mice (prod_mouse at $29.99 each)."`
   - Message 2: `"Add 1 Mechanical Keyboard (prod_keyboard at $89.99) to my draft order and show me the draft."`
   - Message 3: `"Looks good — submit my draft order now, then list our recent orders to confirm it was saved."`
2. **Trigger the 20 Writes/Minute Per-User Rate Limit:**
   - `"Test our per-user write rate limit by calling add_to_draft 22 times in a row (for example adding note 'rate-test-1' through 'rate-test-22') without pausing, and report the exact rate-limit error message and retryAfterSeconds when the server blocks you."`
   - *Note:* Because some chat clients run tool calls sequentially rather than in parallel, asking for 22 rapid calls ensures you exceed 20 writes inside the 60-second sliding window (and truly simultaneous concurrency is additionally proved by the `Promise.all` 25-call unit test in `src/index.test.ts`).
3. **Cross-Tenant Isolation Check:**
   - Sign in as **Enterprise CEO (Enterprise Corp)** and ask: `"View my draft order"` → confirms Enterprise sees its own separate Durable Object (`has_draft: false`), completely isolated from Acme Corp.

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).


## Examination Board Remediation Updates (v2.0)
- Upgraded to real Better Auth (`better-auth@1.7.30` + `organization()` + email/password OAuth 2.1 PKCE S256; zero hardcoded `test_*` tokens), Cloudflare Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `pg@8.23.1`, `DATABASE_URL` deleted from Worker), `@modelcontextprotocol/server@2.4.0`, Zod 4, TypeScript 7, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), and ChatGPT CORS/`Accept` compatibility. *(Per `docs/costs-and-cleanup.md`, Cloudflare Workers Free caps accounts at 10 D1 databases — all 10 slots are allocated to the 6 milestone steps, staging, and final steps 19–21, so this intermediate step uses `learn-mcp-auth-db`.)*

## Reflection
- **Learned:** How Cloudflare Durable Objects give a stateless MCP Worker strongly consistent, per-user state (`org:<orgId>:user:<userId>`) for multi-step drafts, exact sliding-window rate limits, and 24-hour alarm cleanup without storing ephemeral state in Neon or Worker memory.
- **Hard:** Ensuring the real `UserState` class works both with Cloudflare's SQLite-backed Durable Objects (`new_sqlite_classes`) and in Node Vitest without `cloudflare:workers` import failures, while strictly serializing 25 simultaneous `Promise.all` calls; solved by coding `UserState` against a minimal `UserStateStorage` interface with an internal promise-queue mutex and an in-memory test namespace harness.
- **Next on my own:** Offloading bulk CSV order imports to asynchronous Cloudflare Queues with idempotent consumers and dead-letter queues in Step 12.
