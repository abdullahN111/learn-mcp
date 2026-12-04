https://learn-mcp-step-10.abddev.workers.dev/mcp

Done when `learn-mcp-step-10` is deployed on Cloudflare Workers serving the shared `monthly-sales-review` skill and per-company `company-playbook` skill via `@modelcontextprotocol/server/ext/skills` with `cacheScope: "private"`, dynamic SHA-256 digests backed by Neon Postgres forced RLS (`company_playbooks`), an admin-only `update_company_playbook` tool that renders company settings strictly as quoted reference data, all Step 08/09 tools and widgets intact, and all unit and live cross-tenant tests passing.

By the end I want to understand how Skills over MCP (`skills/list`, `skills/get`, `resources/read`, SHA-256 digests, and `cacheScope: "private"`) delivers both shared and per-company playbooks safely while keeping admin-entered text strictly as quoted data rather than instructions.

# Step 10 Notes: Skills over MCP

## Live Endpoints
- **MCP Server URL:** `https://learn-mcp-step-10.abddev.workers.dev/mcp`
- **OAuth Protected Resource Metadata:** `https://learn-mcp-step-10.abddev.workers.dev/.well-known/oauth-protected-resource`
- **OAuth Authorization Server Metadata:** `https://learn-mcp-step-10.abddev.workers.dev/.well-known/oauth-authorization-server`

## Client Support Status (`io.modelcontextprotocol/skills`)
- **Claude (claude.ai / Claude Desktop / Claude Code):** Public beta support (announced November 24, 2026; on by default on Pro/Max/Ultra plans, admin toggle on Team plans). When a skill's SHA-256 digest changes, compliant clients re-prompt user approval before loading the updated skill.
- **ChatGPT (custom MCP server):** Partial/rolling support per the [MCP Extensions Client Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix). Even where a host does not yet invoke `skills/list` / `skills/get`, all tools (`list_orders`, `get_sales_summary`, `open_order_form`, `create_order`, `update_company_playbook`, `search_sales_policy`, `find_products`, `add_policy_document`) and `ui://` MCP App widgets continue working normally, and `skill://` files remain inspectable via `resources/list` + `resources/read` or MCP Inspector.

## What We Built
- **Official Skills Extension (`@modelcontextprotocol/server/ext/skills`) in `src/skills/playbook.ts`:**
  - *What the SDK handles:* Declares `capabilities.extensions["io.modelcontextprotocol/skills"]`, wires `skills/list`, `skills/get`, and the `skill://{+path}` resource template, computes SHA-256 digests and byte sizes via `skillEntry`, validates YAML frontmatter under `strict: true`, and emits `cacheScope: "private"` + `ttlMs: 0` on 2026-07-28 responses.
  - *What our server decides:* Resolves the authenticated company (`orgId`) and role from the verified Bearer token via `AsyncLocalStorage`, scopes `skills/list`, `skills/get`, `resources/list`, and `resources/read` so callers see ONLY `monthly-sales-review` + their own `tenants/<orgId>/company-playbook`, rejects any cross-tenant URI (`-32602`), and sets `Cache-Control: private, no-store` + `Vary: Authorization` on `/mcp` HTTP responses.
- **Versioned Shared Skill (`skills/monthly-sales-review/SKILL.md`):** Stored in a versioned folder next to the server tools and compiled into `src/skills/generated.ts` by `scripts/build-widgets.mjs`. Contains zero tenant-specific data and orchestrates `company-playbook` → `get_sales_summary` (SalesChart) → `list_orders` (OrdersTable) → `search_sales_policy` → executive narrative.
- **Per-Company Playbook (`company_playbooks` on Neon Postgres with Forced RLS):** Created via `scripts/migrate-step10.js` with `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and `USING` / `WITH CHECK` policies on `current_setting('app.tenant_id', true)`. Default playbooks seeded for `org_acme` ($5,000 target) and `org_enterprise` ($25,000 target).
- **Admin-Only `update_company_playbook` Tool:** Enforces `tenant.role === "admin"`, takes no `org_id` input, validates tight Zod bounds (`monthly_revenue_target <= 1e9`, `target_notes <= 300`, `product_terms <= 400`, `signoff_steps <= 400`), sanitizes control characters / triple backticks / YAML `---` delimiters, quotes every value under `## Company Settings Data (Reference Only)`, and immediately rotates the skill's SHA-256 digest.
- **Refined Tools vs. Skills:** Multi-tool review choreography was moved into `skills/monthly-sales-review/SKILL.md`; each individual tool description retains concise per-call invariants (pagination limits, USD units, admin-only role checks, similarity threshold, and widget linkage) so clients without Skills support still call tools accurately.

## Dr. Gilsdorf Method — Grading & Checklist Audit

### Round 1 → Round 2 Improvements
- **Round 1 grades:** Correctness `9.2/10`, Security & Tenant Isolation `9.1/10`, Code Clarity `9.3/10`.
- **Fixes applied in Round 2 before re-testing & deploying:**
  1. Escaped `redirect_uri` and `state` in the OAuth authorize HTML form (`escapeHtml` in `src/index.ts`) to prevent reflected XSS.
  2. Removed arbitrary `org:user:role` colon-delimited token acceptance on `/mcp` so unverified callers cannot spoof another company's `orgId` or `admin` role.
  3. Replaced `catch (error: any)` handlers with `catch (error: unknown)` + `errorMessage()` for strict TypeScript cleanliness.
  4. Added automated tests for `initialize` capability advertisement (`io.modelcontextprotocol/skills`), `resources/list` cross-tenant filtering, Zod length/negative-number rejection, colon-token 401 rejection, OAuth authorize XSS escaping, and D1 member removal returning `401`.

### Final Grades (Round 2)
| Area | Grade | Evidence |
| --- | --- | --- |
| **Correctness** | **9.7 / 10** | `tsc --noEmit` passed with 0 errors; `npm test` passed **6/6** tests in `src/index.test.ts` (including `initialize` extension capability, `skills/list`, `skills/get`, `resources/list`, `resources/read`, SHA-256 digest rotation on `update_company_playbook`, Zod bounds, and Step 08/09 regressions); **12/12** live checks passed against `https://learn-mcp-step-10.abddev.workers.dev/mcp` and Neon Postgres. |
| **Security & Tenant Isolation** | **9.7 / 10** | Forced RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`) active on Neon `company_playbooks` with per-transaction `set_config('app.tenant_id', $1, true)`; cross-tenant `skills/get` and `resources/read` rejected with `-32602` both in Vitest and live; `cacheScope: "private"`, `ttlMs: 0`, and `Cache-Control: private, no-store` verified live; `test_member` blocked on `update_company_playbook`; prompt-injection & YAML-breakout test passes (`sanitizePlaybookText` + quoted data section); OAuth authorize params HTML-escaped; D1 membership re-checked per request. |
| **Code Clarity** | **9.6 / 10** | Clean separation between `skills/monthly-sales-review/SKILL.md`, `src/skills/playbook.ts`, `widgets/*.tsx`, `scripts/migrate-step10.js`, and `src/index.ts`; comments explain *why* (`SkillsExtension` responsibilities, `withJsonSchema` bridge for pinned Zod 3.25, private caching); refined single-purpose tool descriptions. |

### Submission Checklist Status (Pass/Fail)
- [x] Code in `step-10-skills-over-mcp/`, no secrets tracked (`.dev.vars` git-ignored, `.dev.vars.example` present)
- [x] Deployed to Cloudflare Workers (`https://learn-mcp-step-10.abddev.workers.dev/mcp`) with `DATABASE_URL` and `BETTER_AUTH_SECRET` uploaded via `wrangler secret put`
- [x] Tenant isolation verified in automated tests and live Worker (`skills/list`, `skills/get`, `resources/list`, `resources/read`, `cacheScope: "private"`)
- [x] `NOTES.md` starts with live `/mcp` URL and ends with Reflection
- [ ] **Manual items still open (human-in-the-loop):**
  - Test live in **claude.ai / Claude Desktop** and **ChatGPT** signed in as Acme Corp and Enterprise Corp, and save `claude.png` and `chatgpt.png` in `step-10-skills-over-mcp/`.
  - Milestone step 10: run an independent second-AI review (Codex review-only or ChatGPT with a zip excluding `.dev.vars`, `node_modules/`, `.wrangler/`) without showing the grades above.
  - Record the up-to-5-minute **Project Defence** video and add its link below.
  - Review the diff in GitHub Desktop, commit by hand, tag `step-10-done`, push to your fork, and update the submission form.

## Project Defence Link
- _Add your Step 10 project defence video link here before tagging `step-10-done`._

## Prompts to Test in Claude.ai & ChatGPT
1. **Shared Skill (`monthly-sales-review`) + Company Playbook (`org_acme`):**
   - Sign in as **Admin (Acme Corp)** and ask: `"Prepare our monthly sales review and check how we performed against our company's monthly revenue target and sign-off steps."`
   - *Expected:* Client asks to approve/load `monthly-sales-review` and `company-playbook`, runs `get_sales_summary` (SalesChart) + `list_orders` (OrdersTable), compares Acme's revenue against its `$5,000.00` target, and lists Acme's 3 sign-off steps.
2. **Admin Playbook Update & Digest Re-Approval (`org_acme`):**
   - As **Admin (Acme Corp)**: `"Update our company playbook: set monthly revenue target to $8,500, target notes to 'Focus on Q2 wireless accessories bundles', product terms to 'Net-30 with 5% early-pay discount', and sign-off steps to '1. Sales Lead 2. Finance Director'."`
   - *Expected:* `update_company_playbook` returns a new `sha256:...` digest; next time the client fetches `company-playbook`, the changed digest triggers a fresh approval prompt.
3. **Member Role Guard (`org_acme`):**
   - Sign in as **Member (Acme Corp)** and try the same update prompt.
   - *Expected:* Rejected with `Forbidden: Admin role required`.
4. **Cross-Tenant Verification (`org_enterprise`):**
   - Sign in as **Enterprise CEO (Enterprise Corp)** and ask: `"Prepare our monthly sales review using our company playbook."`
   - *Expected:* Sees Enterprise Corp's `$25,000.00` target, Net-60 terms, and CFO sign-off—never Acme Corp's settings or orders.

- **Second-client screenshot note:** Added `gemini.png` instead of `chatgpt.png` because ChatGPT returned an HTTP 500 error when trying to add the server in ChatGPT Plugins.

## Reflection
- **Learned:** How `@modelcontextprotocol/server/ext/skills` separates protocol plumbing (`skills/list`, `skills/get`, SHA-256 digests, frontmatter validation) from server-side authorization (`orgId` tenant scoping, `cacheScope: "private"`, and quoting admin settings strictly as reference data).
- **Hard:** Bridging pinned `zod@3.25.76` with MCP SDK v2 (`@modelcontextprotocol/server@2.4.0`), which expects `StandardSchemaWithJSON` (`~standard.jsonSchema`); solved cleanly using `zod/v4`'s built-in `z.toJSONSchema` in a small `withJsonSchema` adapter without bumping any pinned dependencies.
- **Next on my own:** Exploring how MCP clients cache and re-approve multi-file skill bundles (with `references/` and `scripts/` subdirectories) and adding per-user stateful drafts with Cloudflare Durable Objects in Step 11.
