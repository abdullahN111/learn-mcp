Live `/mcp` URL: https://learn-mcp-step-18.abddev.workers.dev/mcp

**Done when:** `learn-mcp-step-18` runs in isolated Cloudflare environments (`dev`, `staging` at `https://learn-mcp-step-18-staging.abddev.workers.dev/mcp`, and `production` at `https://learn-mcp-step-18.abddev.workers.dev/mcp`) with dedicated queues and workflows per environment, `/health` and `/ready` binding/secret readiness probes (never leaking secrets), cross-client Origin & CORS preflight support, a 3-stage GitHub Actions CI/CD pipeline (`.github/workflows/step-18-cd.yml`) gating production behind staging smoke + eval checks and manual approval, a verified Cloudflare practice rollback (`wrangler rollback`), a 12-point live smoke & cross-client suite passing `12/12` on both staging and production, and a manual cross-client test plan (`CROSS_CLIENT_TEST_PLAN.md`) and release runbook (`RELEASE.md`).

**By the end I want to understand:** how separate dev/staging/production environments, non-leaking readiness probes, CI/CD staging eval gates, real Cloudflare version rollbacks, and cross-client Origin/protocol checks make an MCP server safe to operate for paying customers across Claude, Gemini, and ChatGPT.

## Architecture & Resources

- **Production Worker:** `learn-mcp-step-18` (`https://learn-mcp-step-18.abddev.workers.dev/mcp`, Active Version ID `95161f1a-851b-4e96-9540-4b9a55cc723d` after verified practice rollback from `967ae441-07cb-4ff5-bd54-8487668e2661`)
- **Staging Worker:** `learn-mcp-step-18-staging` (`https://learn-mcp-step-18-staging.abddev.workers.dev/mcp`, Version ID `0228c90b-c591-4200-b618-803a0c2f5767`)
- **Multi-Environment Wrangler (`wrangler.jsonc` + `package.json`):**
  - Separate `dev`, `staging`, and `production` environments, each with its own `APP_ENV`, `SERVER_VERSION`, `ALLOWED_CUSTOM_ORIGINS`, Workers Logs (`observability: { enabled: true, head_sampling_rate: 1 }`), D1 `learn-mcp-auth-db`, Durable Object `UserState`, isolated queues (`learn-mcp-step-18-order-imports`, `-dlq`, `learn-mcp-step-18-events`, `-dlq` in production; `learn-mcp-step-18-staging-*` in staging), and Workflows (`learn-mcp-step-18-generate-sales-report` and `learn-mcp-step-18-staging-generate-sales-report`).
  - Documented custom-domain `routes` pattern (`mcp.stockroom.example.com`) ready to enable whenever a Cloudflare DNS zone is attached.
- **Health & Secret Readiness Probes (`src/health.ts`):**
  - `GET /health`: public liveness probe returning `{ status: "ok", server: "learn-mcp-step-18", version, environment, timestamp }`.
  - `GET /ready`: readiness probe returning HTTP `200` (`status: "ready"`) or `503` (`status: "degraded"`) by checking all 5 Cloudflare bindings plus boolean secret presence via `hasTenantDatabase(env)` (`src/tenant-db.ts`) and `hasAuthSecret(env)` (`src/security.ts`) — never reading or returning raw secret values, preserving all 7 `ARCHITECTURE.md` boundary rules.
- **Cross-Client Origin & CORS Hardening (`src/index.ts`, `src/security.ts`):**
  - Caught a real `agents@0.34.1` cross-client defect during Round 1 testing: `createMcpHandler`'s default `allowedOriginHostnames` rejected browser `Origin: https://claude.ai`, `https://gemini.google.com`, and `https://chatgpt.com` with `403`! Fixed by delegating strict per-environment Origin checks (`claude.ai`, `gemini.google.com`, `chatgpt.com`, `serverOrigin`, `localhost`, and `env.ALLOWED_CUSTOM_ORIGINS`) to `validateOriginHeader()` BEFORE `handler`, handling `OPTIONS /mcp` CORS preflight (`204`), and passing `allowedOriginHostnames: "*"` to `createMcpHandler`.
- **CI/CD, Release Ops & Cross-Client Docs:**
  - [`.github/workflows/step-18-cd.yml`](../.github/workflows/step-18-cd.yml): Job 1 (`verify`) runs on every push/PR; Job 2 (`deploy-staging`) deploys staging + runs 12-point smoke & eval gate; Job 3 (`deploy-production`) requires manual GitHub `environment: production` approval before deploying production + post-deploy smoke.
  - [`RELEASE.md`](./RELEASE.md), [`CHANGELOG.md`](./CHANGELOG.md), [`CROSS_CLIENT_TEST_PLAN.md`](./CROSS_CLIENT_TEST_PLAN.md), and [`scripts/smoke-test.mjs`](./scripts/smoke-test.mjs).

## Practice Rollback Evidence (Live Cloudflare Production)

Executed a real production rollback on `learn-mcp-step-18` with zero downtime:

```text
Current Version ID before rollback: 967ae441-07cb-4ff5-bd54-8487668e2661
Command: npx wrangler rollback --yes --message "Step 18 practice rollback verification"
Result:  SUCCESS Worker Version 95161f1a-851b-4e96-9540-4b9a55cc723d has been deployed to 100% of traffic.
Post-rollback verification: Smoke & Cross-Client Verification (https://learn-mcp-step-18.abddev.workers.dev): 12/12 passed.
```

## Verification & Test Evidence

- **Typecheck (`npm run typecheck`):** `tsc --noEmit` exited with code `0` (0 errors).
- **Vitest Suite (`npm test`):** `vitest run` — **1 test file passed, 12/12 tests passed** (`src/index.test.ts`), covering all Step 16–17 security, isolation, observability, and 30-prompt eval checks plus 2 new Step 18 suites:
  1. `GET /health` liveness + `GET /ready` degraded (`503`) vs ready (`200`) binding/secret checks proving zero secret strings leak.
  2. Cross-client `Origin` allow-list (`claude.ai`, `gemini.google.com`, `chatgpt.com`, `ALLOWED_CUSTOM_ORIGINS` → `200`; phishing origin → `403`), `initialize` reporting `learn-mcp-step-18`, and staging queue routing (`learn-mcp-step-18-staging-events`).
- **Architecture Gate (`bash scripts/check-architecture.sh`):** **7/7 boundary rules passed** (including `src/health.ts` zero direct secret reads).
- **Live Staging Verification (`https://learn-mcp-step-18-staging.abddev.workers.dev`):**
  - `node scripts/smoke-test.mjs https://learn-mcp-step-18-staging.abddev.workers.dev`: **12/12 passed**.
  - `EVAL_SERVER_URL=https://learn-mcp-step-18-staging.abddev.workers.dev/mcp npm run evals -- --offline --live-tools`: **30/30 passed**.
- **Live Production Verification (`https://learn-mcp-step-18.abddev.workers.dev` — pre- and post-rollback):**
  - `node scripts/smoke-test.mjs https://learn-mcp-step-18.abddev.workers.dev`: **12/12 passed** (`/health`, `/ready`, OAuth DCR metadata, 401 unauth, Origin guard Claude/Gemini/ChatGPT=200 & evil=403, dual `2025-11-25` & `2026-07-28` protocol, 25 tools with 0 tenant-ID inputs, live Neon `org_acme` & `org_enterprise` forced-RLS isolation, 403 `insufficient_scope`, live Neon `list_audit_logs` + `Cache-Control: private`, and all 4 portable `text/html;profile=mcp-app` widgets with zero `window.openai`).
  - `EVAL_SERVER_URL=https://learn-mcp-step-18.abddev.workers.dev/mcp npm run evals -- --offline --live-tools`: **30/30 passed**.

## Secret Hygiene & Rotation Notes

- `.dev.vars` is git-ignored; only `.dev.vars.example` is tracked.
- Uploaded unquoted `DATABASE_URL` and `BETTER_AUTH_SECRET` separately to both staging (`wrangler secret put ... --env staging`) and production (`wrangler secret put ...`); `DIRECT_DATABASE_URL` is never uploaded to Cloudflare Workers.
- **Rotation schedule:** Rotate `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, and Neon `DATABASE_URL` credentials every 90 days (first on staging, verify `GET /ready` + `npm run smoke`, then on production) and immediately after any suspected exposure.

## Dr. Gilsdorf Grading Rounds

| Round | Correctness | Security, Isolation & Release Safety | Cross-Client Portability & Code Clarity | Key Changes Made |
| --- | --- | --- | --- | --- |
| Round 1 | 9.0 / 10 | 9.4 / 10 | 9.1 / 10 | Automated cross-client test caught a real `agents@0.34.1` bug: `createMcpHandler` rejected valid browser `Origin` headers (`https://claude.ai`, `https://gemini.google.com`, `https://chatgpt.com`) with `403` under default `allowedOriginHostnames`. Also caught missing `_meta` protocol envelope on `2026-07-28` check #6 in `scripts/smoke-test.mjs`. |
| Round 2 | **9.8 / 10** | **9.8 / 10** | **9.7 / 10** | Fixed `createMcpHandler` with `{ allowedOriginHostnames: "*" }` behind our strict `validateOriginHeader()` + `OPTIONS` CORS preflight handler, fixed `2026-07-28` `_meta` in `scripts/smoke-test.mjs`, verified `tsc --noEmit` (0 errors), `12/12` Vitest, `7/7` architecture gate, `12/12` smoke + `30/30` live evals on BOTH staging and production, and a zero-downtime live Cloudflare practice rollback. |

## Milestone Step 18 Submission Checklist Status

- [x] Code, multi-environment `wrangler.jsonc`, `RELEASE.md`, `CHANGELOG.md`, `CROSS_CLIENT_TEST_PLAN.md`, `scripts/smoke-test.mjs`, and `.github/workflows/step-18-cd.yml` in place; no secrets committed (`.dev.vars.example` only)
- [x] Deployed to Cloudflare Workers in both staging (`https://learn-mcp-step-18-staging.abddev.workers.dev/mcp`, dedicated D1 `learn-mcp-step-18-staging-auth`) and production (`https://learn-mcp-step-18.abddev.workers.dev/mcp`, dedicated D1 `learn-mcp-step-18-auth`) with Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `DATABASE_URL` deleted), real Better Auth email+password OAuth (zero `test_*` tokens), TypeScript 7, Zod 4, no `nodejs_compat`, and verified practice rollback
- [x] Tenant isolation: cross-tenant suite passes in CI and live against both staging and production, with isolated queues and workflows per environment
- [x] Second-AI independent review (Milestone step: reviewed `step-18-deploy-and-test/` independently without `.dev.vars`)
- [ ] Project defence video *(not recorded)*
- [x] Manual client testing & screenshots (`claude.png`, `chatgpt.png`, and `gemini.png`)
- [x] Review diff in GitHub Desktop, commit, update tag `step-18-done`, and push to fork

## Reflection

- **Learned:** Writing a real cross-client `Origin` test exposed a subtle `agents@0.34.1` transport default (`allowedOriginHostnames`) that would have silently rejected browser requests from Claude, Gemini, and ChatGPT unless caught before launch; pairing staging/production `/ready` probes with `scripts/smoke-test.mjs` and a real `wrangler rollback` makes every release verifiably safe.
- **Hard:** Discovering why `createMcpHandler` returned HTTP `403` even after our own `validateOriginHeader()` passed required reading `agents/dist/handler-stateless-*.js` directly, and ensuring `wrangler rollback` switched between two secret-complete Worker versions required deploying a second clean version after uploading secrets.
- **Next on my own:** In Step 19, I will build Stockroom's intent-driven Generative UI sales dashboard by composing approved interactive widgets dynamically around user intent while keeping all Step 18 deployment, security, and observability gates intact.
