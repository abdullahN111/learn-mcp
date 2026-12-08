Live `/mcp` URL: https://learn-mcp-step-16.abddev.workers.dev/mcp

**Done when:** `learn-mcp-step-16` includes a complete threat model in `SECURITY.md` mapping risks R1–R10 to implemented server defenses and automated tests, enforces JWT issuer/audience/expiry checks and Origin validation, protects every tool with least-privilege OAuth scopes (`requireScopes` + `403 insufficient_scope`) and RBAC, requires HMAC-sealed confirmation (native 2026-07-28 elicitation + universal two-call fallback) on destructive tools (`cancel_order`, `clear_draft`, `cancel_sales_report`), frames untrusted DB/event text against prompt injection, redacts secrets from all errors/logs, records forced-RLS audit logs (`list_audit_logs`), passes all Vitest + live security checks, and runs live on Cloudflare.

**By the end I want to understand:** how defense-in-depth secures an MCP server when neither the model nor client UI can be trusted — combining audience-bound tokens, granular per-tool scopes, HMAC-sealed `requestState` confirmations bound to `(orgId, userId, tool, argsHash, exp)`, untrusted-data framing, and redacted forced-RLS audit logging.

## Threat Model & Key Hardening Highlights

Full threat model, risk-to-test matrix, and secret rotation runbook live in [`SECURITY.md`](./SECURITY.md).

- **Worker:** `learn-mcp-step-16` (`https://learn-mcp-step-16.abddev.workers.dev/mcp`, Version ID `40e50bad-0a1b-4f8f-8094-797dddfd6a26`)
- **Token & Origin Validation (`src/security.ts`):** `verifyAccessToken` verifies HS256 JWT signature (`crypto.subtle.verify`), exact `iss`, exact server `aud` (`<origin>/mcp` or `<origin>`), `exp`, and re-checks live D1 membership/role whenever `DB` is bound. `validateOriginHeader` rejects untrusted cross-origin browser requests with `403 Forbidden`. User Bearer tokens are never passed to downstream services.
- **Per-Tool Scopes & RBAC:** `TOOL_POLICIES` + pre-dispatch HTTP `403 Forbidden` with `WWW-Authenticate: Bearer realm="/mcp", error="insufficient_scope", scope="..."` + MCP SDK v2 `requireScopes(...)` on tools. Notice what `requireScopes` checks (token scopes) vs what our server checks (live D1 role & Neon forced RLS).
- **HMAC-Sealed Confirmation (`requireSealedConfirmation`):** Uses WebCrypto HMAC-SHA256 (`REQUEST_STATE_SECRET || BETTER_AUTH_SECRET`, domain-separated) binding `{ v: 1, orgId, userId, tool, argsHash, confirmWord, exp (5 min), nonce }` for all destructive tools (`cancel_order`, `clear_draft`, `cancel_sales_report`). Works both via native 2026-07-28 `inputRequired.elicit` (with `ServerOptions.requestState.verify`) and via two-call fallback (`confirmation_token` + `confirm_text`). Never asks for passwords, tokens, or payment details.
- **Prompt Injection & Output Hygiene:** `sanitizeUntrustedText`, `detectPromptInjectionSignals` (audited), and `UNTRUSTED_DATA_NOTICE` on `list_orders`, `find_products`, `search_sales_policy`, and `list_recent_events`.
- **Secret Redaction, Rate Limits & Audit Log:** `redactSecrets` / `safeErrorMessage` scrub DB URLs, Bearer tokens, JWTs, `sess_*`, API keys, hex secrets, and runtime env secret values from errors and audit entries. Per-user DO limits enforce `20 writes/min` and `120 reads/min`. Neon `security_audit_logs` (forced RLS, migrated via `scripts/migrate-step16.js`) is exposed to admins via `list_audit_logs` (`audit:read`).
- **Isolated Step 16 Resources:** Queues `learn-mcp-step-16-order-imports` (+ `-dlq`) and `learn-mcp-step-16-events` (+ `-dlq`), Workflow `learn-mcp-step-16-generate-sales-report`, D1 `learn-mcp-auth-db`, Durable Object `UserState`.

## Verification & Test Evidence

- **Typecheck (`npm run typecheck`):** `tsc --noEmit` exited with code `0` (0 errors).
- **Unit & Security Proof Suite (`npm test`):** `vitest run` — **1 test file passed, 6/6 tests passed** (`src/index.test.ts`):
  1. JWT `iss`, `aud` (wrong server audience refused `401`), `exp` (expired refused `401`), live D1 role demotion (`403`), and untrusted `Origin` header (`403`).
  2. Per-tool OAuth scopes (`test_viewer` → `403 insufficient_scope="sales:write"` on `create_order`; `test_member` → `403 insufficient_scope="sales:admin"` on `cancel_order` and `"audit:read"` on `list_audit_logs`), all recorded in `security_audit_logs`.
  3. HMAC-sealed confirmation (both universal two-call fallback on `cancel_order` and native 2026-07-28 `input_required` elicitation on `clear_draft`): refuses tampered signature, expired token, cross-company replay (`-32602 "Invalid or expired requestState"` / company mismatch), altered arguments (`argsHash` mismatch), and wrong `confirm_text`; succeeds on valid confirmation.
  4. Prompt injection & input validation: malicious instruction in record text is sanitized, framed with `UNTRUSTED_DATA_NOTICE`, logged with `injection_signal_detected: true`, and triggers zero writes; oversized `create_order` (>50 items) rejected by Zod.
  5. Cross-tenant isolation (audit logs, orders, tasks, events), stale background authority (removed user in `input_required` cancels task; demoted approver before publish refuses report), and SSRF webhook + 302 redirect blocking.
  6. Secret redaction (DB URLs, tokens, JWTs, Stripe keys, runtime env secrets), 20 writes/min DO rate limit (`rate_limited` audited), and full Step 08–15 regression check (all 25 tools, Tasks, Events, Step 16 Import Queue, Skills, widgets).
- **Live Cloudflare End-to-End Verification (`https://learn-mcp-step-16.abddev.workers.dev/mcp` — 10/10 passed):**
  1. Untrusted `Origin: https://evil.example.com` → HTTP `403`.
  2. Invalid Bearer token → HTTP `401`.
  3. `test_viewer` calling `create_order` → HTTP `403` with `WWW-Authenticate: Bearer realm="/mcp", error="insufficient_scope", scope="sales:write", resource_metadata="..."`.
  4. `test_member` calling `cancel_order` → HTTP `403`.
  5. `tools/list` returned `25` tools.
  6. Created live order `ord_1796463905683_e4qi` → step-1 `cancel_order` returned `requires_confirmation: true` with HMAC-sealed `confirmation_token`.
  7. Cross-company replay from `org_enterprise` refused (`Confirmation state does not belong to your company.`).
  8. Valid admin confirmation cancelled `ord_1796463905683_e4qi` in Neon (`status: "cancelled"`, `cancelled_by: "user_alice"`).
  9. `list_audit_logs` returned `6` redacted entries for `org_acme` and leaked `0` entries to `org_enterprise`.

## Dr. Gilsdorf Grading Rounds

| Round | Correctness | Security & Tenant Isolation | Code Clarity | Key Changes Made |
| --- | --- | --- | --- | --- |
| Round 1 | 9.3 / 10 | 9.3 / 10 | 9.4 / 10 | Fixed `inputRequired.elicit` `requestedSchema` to plain JSON Schema object so native 2026-07-28 elicitation returns `resultType: "input_required"` cleanly (6/6 Vitest passed). Identified 3 polish items: add explicit `payload.v === 1` version check in `verifyConfirmationState`; apply `UNTRUSTED_DATA_NOTICE` + `sanitizeUntrustedText` + `enforceReadRateLimit` consistently to `find_products`, `search_sales_policy`, and `list_recent_events`; document bootcamp test token removal for client production in `SECURITY.md`. |
| Round 2 | **9.7 / 10** | **9.8 / 10** | **9.6 / 10** | Applied all 3 hardening polish items across `src/security.ts`, `src/index.ts`, `SECURITY.md`, and `src/index.test.ts`; verified `tsc --noEmit` (0 errors), 6/6 Vitest, and 10/10 live security checks on Cloudflare. |

## Submission Checklist Status

- [x] Code and `SECURITY.md` in `step-16-security-hardening/`, no secrets committed (`.dev.vars.example` only)
- [x] Deployed to Cloudflare Workers (`https://learn-mcp-step-16.abddev.workers.dev/mcp`) with 10/10 live security checks verified
- [x] `SECURITY.md` threat model maps R1–R10 to fixes and passing tests
- [x] Destructive tools (`cancel_order`, `clear_draft`, `cancel_sales_report`) require HMAC-sealed confirmation (native elicitation + two-call fallback) and refuse changed, expired, tampered, or cross-company confirmations
- [x] Tenant isolation & stale background authority verified by passing tests
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] Review diff in GitHub Desktop, commit, tag `step-16-done`, push to fork, and update submission form


## Examination Board Remediation Updates (v2.0)
- Upgraded to real Better Auth (`better-auth@1.7.30` + `organization()` + email/password OAuth 2.1 PKCE S256; zero hardcoded `test_*` tokens), Cloudflare Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `pg@8.23.1`, `DATABASE_URL` deleted from Worker), `@modelcontextprotocol/server@2.4.0`, Zod 4, TypeScript 7, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), and ChatGPT CORS/`Accept` compatibility. *(Per `docs/costs-and-cleanup.md`, Cloudflare Workers Free caps accounts at 10 D1 databases — all 10 slots are allocated to the 6 milestone steps, staging, and final steps 19–21, so this intermediate step uses `learn-mcp-auth-db`.)*

## Reflection

- **Learned:** Security hardening in an MCP server relies on defense in depth where the server never trusts the LLM or client UI: audience-bound JWTs + live D1 checks, granular per-tool scopes (`403 insufficient_scope`), HMAC-sealed `requestState` confirmations bound to `(orgId, userId, tool, argsHash, exp)`, untrusted-data framing, and redacted forced-RLS audit logs.
- **Hard:** Wiring native 2026-07-28 MCP elicitation (`inputRequired.elicit` + `ServerOptions.requestState.verify`) alongside a universal two-call fallback for clients without elicitation initially tripped on passing a Zod wrapper instead of a plain JSON Schema object to `inputRequired.elicit`; inspecting SDK v2.4's `normalizeElicitInputParams` resolved it cleanly so both modes share one HMAC codec.
- **Next on my own:** In Step 17, I will build an automated eval harness through the Claude API's MCP connector, add structured logs/traces, and verify tool accuracy and safety systematically before production release.
