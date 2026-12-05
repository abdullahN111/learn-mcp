# Release & Rollback Runbook — Stockroom MCP Server (`learn-mcp-step-18`)

## 1. Environments & Isolation Matrix

| Environment | Worker Name | URL | Queues (Isolated) | Workflow | Secrets Scope |
| --- | --- | --- | --- | --- | --- |
| **dev** | `learn-mcp-step-18-dev` | `http://127.0.0.1:8787` | `learn-mcp-step-18-staging-*` (dev preview) | `learn-mcp-step-18-dev-generate-sales-report` | Local `.dev.vars` (git-ignored) |
| **staging** | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.abddev.workers.dev/mcp` | `learn-mcp-step-18-staging-order-imports` (+ `-dlq`), `learn-mcp-step-18-staging-events` (+ `-dlq`) | `learn-mcp-step-18-staging-generate-sales-report` | `wrangler secret put <KEY> --env staging` |
| **production** | `learn-mcp-step-18` | `https://learn-mcp-step-18.abddev.workers.dev/mcp` *(or custom domain `mcp.stockroom.example.com`)* | `learn-mcp-step-18-order-imports` (+ `-dlq`), `learn-mcp-step-18-events` (+ `-dlq`) | `learn-mcp-step-18-generate-sales-report` | `wrangler secret put <KEY>` (production) |

### Custom Domain Configuration
When a Cloudflare DNS zone is attached, uncomment the `routes` block in `wrangler.jsonc`:
```jsonc
"routes": [{ "pattern": "mcp.stockroom.example.com", "custom_domain": true }]
```
And update `EXPECTED_ISSUER` (if custom issuer) or rely on dynamic `url.origin` OAuth metadata (`/.well-known/oauth-protected-resource`), which automatically adapts to the custom domain.

---

## 2. Pre-Release Checklist (Every Release)

1. **Version & Changelog:** Bump `version` in `package.json`, `SERVER_VERSION` in `wrangler.jsonc`, and add an entry to `CHANGELOG.md`.
2. **Local & CI Gates:** All 4 checks must pass with exit code `0`:
   - `npm run typecheck` (`tsc --noEmit`)
   - `npm test` (unit, MCP integration, cross-tenant isolation, health & observability)
   - `npm run evals -- --offline --no-network` (30/30 schema & tenant-safety check)
   - `bash scripts/check-architecture.sh` (7/7 boundary rules)
3. **Secrets Parity:** Verify `GET /ready` returns HTTP `200` (`status: "ready"`, `missing: []`) on staging before promoting to production. Never upload `DIRECT_DATABASE_URL` to Cloudflare Workers; strip surrounding quotes from `.dev.vars` before piping to `wrangler secret put`.
4. **Staging Verification & Eval Gate:**
   - `npm run deploy:staging`
   - `SMOKE_BASE_URL=https://learn-mcp-step-18-staging.abddev.workers.dev npm run smoke` (12/12 must pass)
   - `EVAL_SERVER_URL=https://learn-mcp-step-18-staging.abddev.workers.dev/mcp npm run evals` (blocks release if pass rate drops)
5. **Production Release & Gradual Rollout:**
   - Standard promote: `npm run deploy:production` (or `npm run deploy`).
   - Gradual rollout (canary 10% -> 100%):
     ```bash
     npm run build:widgets
     npx wrangler versions upload
     npx wrangler versions deploy <PREV_VERSION_ID>@90 <NEW_VERSION_ID>@10 --yes
     # Watch Workers Logs & Metrics for 10 minutes, then shift to 100%:
     npx wrangler versions deploy <NEW_VERSION_ID>@100 --yes
     ```
6. **Post-Release Watch (First 15 Minutes):**
   - Run `npx wrangler tail learn-mcp-step-18 --format json` and check:
     - `GET /health` and `GET /ready` return HTTP `200`.
     - Zero spike in `event = "mcp.tool.completed"` with `outcome = "error"`.
     - Zero unexpected `401` (`mcp.request.unauthorized`) or `403` (`mcp.request.origin_blocked`) bursts.
     - `db.tenant_tx` span p95 `duration_ms` remains healthy and zero messages land in `*-dlq`.

---

## 3. Emergency Rollback Procedure (< 30 Seconds)

If production shows elevated 5xx errors, broken widget rendering, or unexpected auth denials:

```bash
cd step-18-deploy-and-test
# 1. Inspect recent Cloudflare Worker deployments/versions
npx wrangler deployments list

# 2. Immediately roll back to the previous known-good version
npx wrangler rollback --yes --message "Rollback due to post-release issue"

# 3. Verify health, readiness, and 12-point smoke suite on rolled-back version
npm run smoke
```

- **Database rollback note:** Keep Neon schema migrations backward-compatible (additive columns/tables first) so rolling back Worker code never crashes against a newer database schema.
