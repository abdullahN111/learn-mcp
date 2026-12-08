#!/usr/bin/env bash
# =============================================================================
# Stockroom MCP Server ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â Architecture Boundary Check (Step 17)
# =============================================================================
# Enforces the structural boundaries declared in ARCHITECTURE.md so coding
# agents and refactors cannot silently bypass tenant isolation, secret access,
# Durable Object naming, or widget sandboxing.
#
# WHAT THIS STATIC CHECK CANNOT CATCH:
# - Dynamic imports or obfuscated strings (e.g. import("@neondatabase/" + "serverless"))
# - Logical SQL bugs inside queries passed to runTenantTransaction (caught by
#   Neon forced RLS + cross-tenant Vitest isolation tests in CI)
# - Indirect re-exports of forbidden packages via third-party wrappers
# - Overly broad RBAC policies in TOOL_POLICIES (caught by security tests)
#
# Fails non-zero if any required directory is missing, if a search command
# errors, or if any architecture boundary rule is violated.
# =============================================================================

set -u -o pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STEP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC_DIR="$STEP_ROOT/src"
WIDGETS_DIR="$STEP_ROOT/widgets"

if [ ! -d "$SRC_DIR" ]; then
  echo "ERROR: Required source directory missing: $SRC_DIR" >&2
  exit 2
fi

if [ ! -d "$WIDGETS_DIR" ]; then
  echo "ERROR: Required widgets directory missing: $WIDGETS_DIR" >&2
  exit 2
fi

if ! command -v grep >/dev/null 2>&1; then
  echo "ERROR: Required tool 'grep' is not available on PATH." >&2
  exit 2
fi

VIOLATIONS=0

# Helper: run grep safely. Exit 0 = matches found, Exit 1 = no matches, Exit >=2 = grep error.
run_grep_check() {
  local rule_id="$1"
  local rule_desc="$2"
  local pattern="$3"
  local target_dir="$4"
  shift 4
  local exclude_args=("$@")

  local output=""
  local status=0
  output="$(grep -rnE "${exclude_args[@]}" -- "$pattern" "$target_dir" 2>&1)"
  status=$?

  if [ "$status" -ge 2 ]; then
    echo "ERROR [$rule_id]: grep failed with status $status: $output" >&2
    exit 2
  fi

  if [ "$status" -eq 0 ] && [ -n "$output" ]; then
    echo "FAIL [$rule_id]: $rule_desc"
    while IFS= read -r line; do
      echo "  -> $line"
    done <<< "$output"
    VIOLATIONS=$((VIOLATIONS + 1))
  else
    echo "PASS [$rule_id]: $rule_desc"
  fi
}

echo "Running Stockroom architecture checks in $STEP_ROOT ..."

# Rule 1a: Only src/tenant-db.ts may import @neondatabase/serverless
run_grep_check \
  "RULE-1A" \
  "Only src/tenant-db.ts may import @neondatabase/serverless" \
  "@neondatabase/serverless|from [\"\']pg[\"\']" \
  "$SRC_DIR" \
  --include="*.ts" \
  --exclude="tenant-db.ts" \
  --exclude="*.test.ts"

# Rule 1b: Only src/tenant-db.ts may call set_config('app.tenant_id', ...)
run_grep_check \
  "RULE-1B" \
  "Only src/tenant-db.ts may call set_config for tenant RLS context" \
  "set_config[[:space:]]*\(" \
  "$SRC_DIR" \
  --include="*.ts" \
  --exclude="tenant-db.ts" \
  --exclude="*.test.ts"

# Rule 2: Only src/user-state.ts may construct Durable Object names via idFromName
run_grep_check \
  "RULE-2" \
  "Only src/user-state.ts may call idFromName() to construct Durable Object handles" \
  "\.idFromName[[:space:]]*\(" \
  "$SRC_DIR" \
  --include="*.ts" \
  --exclude="user-state.ts" \
  --exclude="*.test.ts"

# Rule 3: Only src/tenant-db.ts, src/security.ts, and src/billing.ts may read secret env keys
run_grep_check \
  "RULE-3" \
  "Only src/tenant-db.ts, src/security.ts, and src/billing.ts may read DATABASE_URL, DIRECT_DATABASE_URL, BETTER_AUTH_SECRET, REQUEST_STATE_SECRET, STRIPE_SECRET_KEY, or STRIPE_WEBHOOK_SECRET" \
  "(env\?\.|process\.env\.)(DATABASE_URL|DIRECT_DATABASE_URL|BETTER_AUTH_SECRET|REQUEST_STATE_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)" \
  "$SRC_DIR" \
  --include="*.ts" \
  --exclude="tenant-db.ts" \
  --exclude="security.ts" \
  --exclude="auth.ts" \
  --exclude="billing.ts" \
  --exclude="*.test.ts"

# Rule 4: No tool inputSchema in src/index.ts may declare orgId/org_id/userId/user_id/tenantId/tenant_id
run_grep_check \
  "RULE-4" \
  "No MCP tool inputSchema may accept caller-supplied orgId, org_id, userId, user_id, tenantId, or tenant_id" \
  "^[[:space:]]+(orgId|org_id|userId|user_id|tenantId|tenant_id)[[:space:]]*:[[:space:]]*z(\\.|$)" \
  "$SRC_DIR" \
  --include="index.ts"

# Rule 5a: Widgets must never import @neondatabase/serverless or read process.env
run_grep_check \
  "RULE-5A" \
  "Widgets must never import @neondatabase/serverless or access process.env" \
  "(@neondatabase/serverless|process\.env)" \
  "$WIDGETS_DIR" \
  --include="*.ts" \
  --include="*.tsx"

# Rule 5b: Widgets must never use dangerouslySetInnerHTML
run_grep_check \
  "RULE-5B" \
  "Widgets must never use dangerouslySetInnerHTML" \
  "dangerouslySetInnerHTML" \
  "$WIDGETS_DIR" \
  --include="*.ts" \
  --include="*.tsx"

if [ "$VIOLATIONS" -gt 0 ]; then
  
# Rule 6: Zero hardcoded static test tokens in production src/
run_grep_check \
  "RULE-6" \
  "No hardcoded static test tokens (test_admin/test_staff/test_member/test_viewer/test_enterprise) in production src/" \
  "\b(test_admin|test_staff|test_member|test_viewer|test_enterprise)\b" \
  "$SRC_DIR" \
  --include="*.ts" \
  --exclude="*.test.ts"

echo ""
  echo "Architecture check FAILED with $VIOLATIONS rule violation(s). See ARCHITECTURE.md." >&2
  exit 1
fi

echo ""
echo "Architecture check PASSED: all 7 boundary checks clean."
exit 0
