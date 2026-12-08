#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
echo "Running Stockroom Inventory architecture checks in $ROOT_DIR ..."
FAILED=0

# RULE-1A: Only src/tenant-db.ts may import pg or @neondatabase/serverless
BAD_1A="$(grep -rnE 'from ["\x27](pg|@neondatabase/serverless)["\x27]' "$ROOT_DIR/src" --exclude='tenant-db.ts' --exclude='*.test.ts' || true)"
if [[ -n "$BAD_1A" ]]; then
  echo "FAIL [RULE-1A]: Postgres driver imported outside src/tenant-db.ts:"
  echo "$BAD_1A"
  FAILED=1
else
  echo "PASS [RULE-1A]: Only src/tenant-db.ts may import pg"
fi

# RULE-1B: Only src/tenant-db.ts may call set_config
BAD_1B="$(grep -rn "set_config(" "$ROOT_DIR/src" --exclude='tenant-db.ts' --exclude='*.test.ts' || true)"
if [[ -n "$BAD_1B" ]]; then
  echo "FAIL [RULE-1B]: set_config called outside src/tenant-db.ts:"
  echo "$BAD_1B"
  FAILED=1
else
  echo "PASS [RULE-1B]: Only src/tenant-db.ts may call set_config for tenant RLS context"
fi

# RULE-2: Only src/user-state.ts may call idFromName()
BAD_2="$(grep -rn 'idFromName(' "$ROOT_DIR/src" --exclude='user-state.ts' || true)"
if [[ -n "$BAD_2" ]]; then
  echo "FAIL [RULE-2]: idFromName() called outside src/user-state.ts:"
  echo "$BAD_2"
  FAILED=1
else
  echo "PASS [RULE-2]: Only src/user-state.ts may call idFromName() to construct Durable Object handles"
fi

# RULE-3: Secret reads confined to tenant-db.ts, security.ts, billing.ts, auth.ts (and test files)
BAD_3="$(grep -rnE '(DATABASE_URL|DIRECT_DATABASE_URL|BETTER_AUTH_SECRET|REQUEST_STATE_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)' "$ROOT_DIR/src" --exclude='tenant-db.ts' --exclude='security.ts' --exclude='billing.ts' --exclude='auth.ts' --exclude='*.test.ts' || true)"
if [[ -n "$BAD_3" ]]; then
  echo "FAIL [RULE-3]: Secret environment keys referenced outside allowed modules:"
  echo "$BAD_3"
  FAILED=1
else
  echo "PASS [RULE-3]: Only src/tenant-db.ts, src/auth.ts, src/security.ts, and src/billing.ts may read secret environment keys"
fi

# RULE-4: No MCP tool inputSchema may accept caller-supplied orgId/userId/tenantId
BAD_4="$(grep -rnE '^\s*(orgId|org_id|userId|user_id|tenantId|tenant_id)\s*:\s*z\.' "$ROOT_DIR/src/index.ts" || true)"
if [[ -n "$BAD_4" ]]; then
  echo "FAIL [RULE-4]: Caller-supplied tenant/user ID found in tool inputSchema:"
  echo "$BAD_4"
  FAILED=1
else
  echo "PASS [RULE-4]: No MCP tool inputSchema accepts caller-supplied orgId, org_id, userId, user_id, tenantId, or tenant_id"
fi

# RULE-5A: Widgets must never import pg, @neondatabase/serverless, ../src/, or access process.env
BAD_5A="$(grep -rnE '(from ["\x27]pg["\x27]|@neondatabase/serverless|process\.env|\.\./src/)' "$ROOT_DIR/widgets" || true)"
if [[ -n "$BAD_5A" ]]; then
  echo "FAIL [RULE-5A]: Forbidden import or process.env in widgets/:"
  echo "$BAD_5A"
  FAILED=1
else
  echo "PASS [RULE-5A]: Widgets never import Postgres drivers, ../src/, or access process.env"
fi

# RULE-5B: Widgets must never use dangerouslySetInnerHTML
BAD_5B="$(grep -rn 'dangerouslySetInnerHTML' "$ROOT_DIR/widgets" || true)"
if [[ -n "$BAD_5B" ]]; then
  echo "FAIL [RULE-5B]: Raw HTML injection API found in widgets/:"
  echo "$BAD_5B"
  FAILED=1
else
  echo "PASS [RULE-5B]: Widgets never use raw HTML injection APIs"
fi

# RULE-6: Zero hardcoded test tokens in production source files
BAD_6="$(grep -rnE '\b(test_admin|test_staff|test_member|test_viewer|test_enterprise)\b' "$ROOT_DIR/src" --exclude='*.test.ts' || true)"
if [[ -n "$BAD_6" ]]; then
  echo "FAIL [RULE-6]: Hardcoded test token backdoor found in production src/:"
  echo "$BAD_6"
  FAILED=1
else
  echo "PASS [RULE-6]: Zero hardcoded test tokens in production src/"
fi

if [[ "$FAILED" -ne 0 ]]; then
  echo "Architecture check FAILED."
  exit 1
fi
echo ""
echo "Architecture check PASSED: all 8 boundary checks clean."
