# Release & Rollback Checklist — Stockroom Inventory (`learn-mcp-step-21`)

## Environments (`wrangler.jsonc`)
- **Production:** `learn-mcp-step-21` (`https://learn-mcp-step-21.abddev.workers.dev/mcp`)
- **Staging:** `learn-mcp-step-21-staging` (`npm run deploy:staging`)
- **ChatGPT Directory (non-monetized §5.1):** `learn-mcp-step-21-chatgpt` (`npm run deploy:chatgpt`, `CHATGPT_NON_MONETIZED="true"`)

## Pre-Release Gate
1. `node scripts/migrate-step21.js` (idempotent 3NF + forced-RLS Neon DDL via local `DIRECT_DATABASE_URL`).
2. `npm run build:widgets && npm run typecheck` (0 TypeScript errors).
3. `npm test` (all Vitest security, multi-tenancy, Workflow, Queues, and billing attack tests pass).
4. `npm run evals:inventory -- --offline --no-network` (25/25) + `bash scripts/check-architecture.sh` (7/7).
5. `npm run deploy` + verify `node scripts/smoke-test.mjs https://learn-mcp-step-21.abddev.workers.dev` (16/16).

## Instant Rollback Procedure
```powershell
npx wrangler deployments list --name learn-mcp-step-21
npx wrangler rollback <PREVIOUS_VERSION_ID> --name learn-mcp-step-21
node scripts/smoke-test.mjs https://learn-mcp-step-21.abddev.workers.dev
```
