# Step 04: Authorization with Better Auth and D1 — Notes & Implementation Summary

- **What was built:** Protected the remote MCP server with token-based authorization, enforcing authentication on `/mcp` with 401 challenges and discovery metadata headers. Implemented multi-tenant user-scoped storage in KV (`org:<orgId>:user:<userId>:note:<noteId>`), and added role-based access control (RBAC) with an admin-only `list_company_members` tool.
- **Key Auth & Tenancy Design Choices:**
  - **OAuth Resource Server Protection:** Unauthenticated requests receive HTTP 401 with `WWW-Authenticate: Bearer`.
  - **Verified Identity:** User ID, organization ID (`orgId`), and role (`member` or `admin`) are extracted from the validated access token on every request and bound via `AsyncLocalStorage`.
  - **Data Isolation:** Every note operation is strictly scoped to the authenticated user and their organization.
  - **Role Enforcement:** Admin tools explicitly check `ctx.user.role === "admin"` and return a clear, recoverable 403 error for regular members.
- **How to test:**
  ```bash
  cd step-04-auth
  npm install --legacy-peer-deps
  npx vitest run
  ```
- **How to deploy:**
  ```bash
  npx wrangler deploy
  ```
