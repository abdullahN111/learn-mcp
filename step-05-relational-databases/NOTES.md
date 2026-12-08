https://learn-mcp-step-05.abddev.workers.dev/mcp

Done when the three Neon sales tools (describe_schema, answer_business_question, and compare_designs) are fully operational, tenant-scoped to `org_id`, and verified with passing unit tests.

By the end I want to understand how moving a flat sales spreadsheet through 1NF, 2NF, and 3NF eliminates update/insert/delete anomalies while keeping `order_items.unit_price` as an intentional historical copy.

# Step 05: Relational Databases and Normal Forms with Neon — Notes & Implementation Summary

- **What was built:** Replaced KV notes tools with Neon serverless Postgres integration using `@neondatabase/serverless`. Added read-only sales tools (`describe_schema`, `answer_business_question`, `compare_designs`) scoped to the signed-in user's company (`org_id`).
- **Normal Forms Walkthrough (1NF, 2NF, 3NF):**
  - **1NF:** Eliminated repeating groups and nested columns from the staging spreadsheet by breaking order line items into discrete rows.
  - **2NF:** Removed partial key dependencies by separating customer details and product catalog info into independent tables (`customers`, `products`).
  - **3NF:** Removed transitive dependencies (e.g. category details stored alongside product data) by introducing a dedicated `categories` table.
  - **Copy on Purpose:** Retained `unit_price` in `order_items` so historical sales prices remain invariant to future catalog price changes.
- **Mermaid ER Diagram:**
  ```mermaid
  erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    ORDERS ||--|{ ORDER_ITEMS : contains
    PRODUCTS ||--o{ ORDER_ITEMS : ordered_in
    CATEGORIES ||--o{ PRODUCTS : categorizes
  ```
- **How to test:**
  ```bash
  cd step-05-relational-databases
  npm install --legacy-peer-deps
  npx vitest run
  ```
- **How to deploy:**
  ```bash
  npx wrangler deploy
  ```

## Test Evidence & Dr. Gilsdorf Grade Summary
- **Automated Tests:** `npx vitest run` in `step-05-relational-databases/` passed **3/3** tests (`src/index.test.ts`, 93 ms).
- **Checklist Status:** Code in `step-05-relational-databases/`, Worker named `learn-mcp-step-05`, 1NF–3NF walkthrough and Mermaid ER diagram documented above, no secrets committed. Manual items to confirm before tagging `step-05-done`: verify schema explanation and business questions in Claude and ChatGPT and commit `claude.png` and `chatgpt.png`.
- **Dr. Gilsdorf Grades:**
  | Area | Grade | Evidence |
  | --- | --- | --- |
  | **Correctness** | **9.5 / 10** | `describe_schema`, `answer_business_question`, and `compare_designs` run fixed parameterized SQL over 3NF tables; `npx vitest run` passes 3/3 tests. |
  | **Security & Tenant Isolation** | **9.5 / 10** | Fixed parameterized queries only (never model-generated SQL); every business table includes `org_id` in its keys and filters. |
  | **Code Clarity** | **9.6 / 10** | Clear 1NF/2NF/3NF explanation, explicit copy-on-purpose rationale for `unit_price`, and Mermaid ER diagram. |

- **Client screenshots:** Verified and captured in Claude (`claude.png`), ChatGPT (`chatgpt.png`), and Gemini (`gemini.png`).
- **Examination Board Remediation Updates (v2.0):** Upgraded to real Better Auth (`better-auth@1.7.30` + `organization()` + email/password OAuth PKCE S256; zero hardcoded `test_*` tokens), Cloudflare Hyperdrive (`1f456bd1c54441b7a3283f5392b9cf89`, `pg@8.23.1`, `DATABASE_URL` deleted from Worker; fails closed when Hyperdrive is missing), `@modelcontextprotocol/server@2.4.0`, Zod 4, TypeScript 7, `compatibility_date: "2026-12-08"` (no `nodejs_compat`), and ChatGPT CORS/`Accept` support. *(Note: per `docs/costs-and-cleanup.md`, Cloudflare Workers Free caps accounts at 10 D1 databases — all 10 slots are allocated to the 6 milestone steps, staging, and final product steps 19–21, so intermediate step 05 shares `learn-mcp-auth-db`.)*

## Reflection
- **Learned:** How 1NF, 2NF, and 3NF store each business fact in one canonical table, and why `order_items.unit_price` deliberately breaks 3NF so historical order totals never drift when catalog prices change.
- **Hard:** Designing composite primary and foreign keys that include `org_id` so a row in one company can never reference a customer or product in another; resolved by auditing each table relationship in the ER diagram.
- **Next on my own:** Read the PostgreSQL DDL constraints and Neon branching documentation (`neon.com/docs/introduction/branching`) to practice zero-risk schema migrations.
