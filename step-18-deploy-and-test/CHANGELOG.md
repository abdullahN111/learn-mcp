# Changelog — Stockroom MCP Server

All notable releases of Stockroom's remote MCP server follow [Semantic Versioning](https://semver.org/).

## [1.18.0] — Step 18: Production Deployment & Cross-Client Verification
- Added multi-environment Wrangler configuration (`dev`, `staging`, `production`) with isolated staging (`learn-mcp-step-18-staging-*`) and production (`learn-mcp-step-18-*`) Cloudflare Queues and Workflows.
- Added `/health` (liveness) and `/ready` (binding & secret-presence readiness without exposing secrets) endpoints via `src/health.ts`.
- Added per-environment `ALLOWED_CUSTOM_ORIGINS` support in `validateOriginHeader` (`src/security.ts`).
- Added 12-point automated smoke & cross-client compatibility script (`scripts/smoke-test.mjs`).
- Extended GitHub Actions CI/CD (`.github/workflows/step-18-cd.yml`) with staging deploy, staging eval gate, and manual-approval production deploy.
- Added `RELEASE.md`, `CROSS_CLIENT_TEST_PLAN.md`, and executed a verified Cloudflare production practice rollback.

## [1.17.0] — Step 17: Testing, Evals and Observability
- Extracted single Neon database + forced-RLS boundary into `src/tenant-db.ts`.
- Added structured JSON logging and correlated custom trace spans (`src/observability.ts`, `OBSERVABILITY.md`).
- Added 30-prompt eval dataset (`evals/prompts.json`), two-part runner (`scripts/run-evals.mjs`), holistic tool-overlap review (`evals/results.md`), and `ARCHITECTURE.md` + `scripts/check-architecture.sh` CI gate.

## [1.16.0] — Step 16: Security Hardening
- Added `SECURITY.md` threat model (R1–R10), HS256 JWT `iss`/`aud`/`exp` verification, Origin allow-list, granular per-tool scopes (`403 insufficient_scope`), HMAC-sealed confirmations on `cancel_order`, `clear_draft`, and `cancel_sales_report`, untrusted-data framing, secret redaction, read/write DO rate limits, and forced-RLS `security_audit_logs`.

## [1.15.0] — Steps 08–15 Foundation
- Built pgvector semantic search, 4 React MCP Apps widgets (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`), Skills over MCP, Durable Object drafts & rate limits, Cloudflare Queues bulk imports, Cloudflare Workflows reports, MCP Tasks, and MCP Events transactional outbox.
