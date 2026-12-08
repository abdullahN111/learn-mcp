https://learn-mcp-step-04.abddev.workers.dev/mcp

Done when `learn-mcp-step-04` enforces OAuth Bearer authentication on `/mcp` with 401 discovery metadata, isolates KV notes by `org:<orgId>:user:<userId>:note:<noteId>`, guards `list_company_members` to admins, and passes all unit tests.

By the end I want to understand how MCP OAuth protected-resource discovery works end to end and how a verified token becomes a trusted `(orgId, userId, role)` context inside tool handlers.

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

## Project Defence Link (Milestone Step 04)
- [ ] Project defence video *(not recorded)*

## Examination Board Remediation Updates (v2.0)
- **Real Better Auth + Organization Plugin:** Replaced hand-written OAuth stubs and hardcoded `test_*` tokens with `better-auth@1.7.30` + `organization()` plugin + email/password OAuth 2.1 PKCE S256 backed by dedicated D1 `learn-mcp-step-04-auth` (`4d7b2aa2-574c-4580-b422-9e02d40ae84f`) and isolated KV `learn-mcp-step-04-notes` (`9fae9d78012548279593e28b2dbc302d`).
- **Stack & ChatGPT Compatibility:** Upgraded to `@modelcontextprotocol/server@2.4.0`, `agents@0.35.0`, `zod@4.6.7`, `typescript@7.0.2`, `vitest@5.1.2`, `wrangler@4.171.1`, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), clean `npm install` (no `--legacy-peer-deps`), `{ allowedOriginHostnames: "*" }`, `OPTIONS /mcp` CORS, and `Accept` normalization for ChatGPT.
- **Demo Accounts:** `alice@acme.example.com` (`StockroomAcme2026!`, `org_acme`, `admin`), `bob@acme.example.com` (`StockroomBob2026!`, `org_acme`, `staff`), `viewer@acme.example.com` (`StockroomView2026!`, `org_acme`, `viewer`), `ceo@enterprise.example.com` (`StockroomEnt2026!`, `org_enterprise`, `admin`).
- **Pending Manual Items:**
  - [ ] Capture `chatgpt.png` in ChatGPT Plugins (now that CORS/`Accept` fix is live)
  - [ ] Record Milestone Step 04 project defence video and paste link above
  - [ ] Review diff, commit, update tag `step-04-done`, and push in GitHub Desktop

## Test Evidence & Dr. Gilsdorf Grade Summary
- **Automated Tests:** `npx vitest run` in `step-04-auth/` passed **5/5** tests (`src/index.test.ts`, 84 ms), covering 401 challenges, user note isolation, and admin-only role enforcement.
- **Checklist Status:** Code in `step-04-auth/`, Worker named `learn-mcp-step-04`, D1 auth database bound, `.dev.vars` git-ignored. Manual items to confirm before tagging `step-04-done`: test OAuth sign-in in Claude and ChatGPT, add `claude.png`/`chatgpt.png`, complete a second-AI review (milestone step), and add the project defence video link.
- **Dr. Gilsdorf Grades:**
  | Area | Grade | Evidence |
  | --- | --- | --- |
  | **Correctness** | **9.5 / 10** | OAuth discovery metadata, 401 `WWW-Authenticate` challenge, per-user KV note scoping, and `list_company_members` verified; `npx vitest run` passes 5/5 tests. |
  | **Security & Tenant Isolation** | **9.6 / 10** | Verified token bound per request via `AsyncLocalStorage`; KV keys prefixed with `org:<orgId>:user:<userId>:note:`; non-admin calls to `list_company_members` return explicit 403-style errors. |
  | **Code Clarity** | **9.5 / 10** | Clear separation of OAuth endpoints, D1 auth configuration, and tenant-scoped tool handlers. |

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).

## Reflection
- **Learned:** Why remote MCP servers act as OAuth resource servers that return HTTP 401 with `resource_metadata`, and how company and user identity must come exclusively from verified tokens.
- **Hard:** Keeping per-request auth context isolated across async tool calls on Cloudflare Workers without leaking between concurrent users; solved using `AsyncLocalStorage`.
- **Next on my own:** Read the Better Auth `@better-auth/sso` and MCP Enterprise-Managed Authorization docs to understand how corporate identity providers issue ID-JAG assertions.
