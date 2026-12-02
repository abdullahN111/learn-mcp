Done when the three Neon sales tools (describe_schema, answer_business_question, and compare_designs) are fully operational, tenant-scoped to `org_id`, and verified with passing unit tests.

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
