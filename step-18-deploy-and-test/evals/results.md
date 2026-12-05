# Stockroom Eval Results — Step 18 (`learn-mcp-step-18`)

## 1. Automated Eval Runner (`npm run evals`)

- **Dataset:** `evals/prompts.json` (30 realistic sales manager, sales staff, and viewer prompts covering all 25 registered tools, 4 MCP Apps widgets, and 1 out-of-scope / cross-tenant refusal case `E30`).
- **Two-part automated script (`scripts/run-evals.mjs`):**
  1. **Part 1 (Choice-only eval, all 30 prompts):** Fetches `tools/list` from `EVAL_SERVER_URL` and calls the Claude Messages API (`ANTHROPIC_API_KEY`) with those exact tool schemas without executing writes.
  2. **Part 2 (Read-only MCP connector eval):** Runs `read_only: true` prompts with `mcp_servers` attached via beta `mcp-client-2025-11-20` (widgets are verified in the manual client pass below because the API connector does not render widgets).
- **Zero-cost / CI status:** `ANTHROPIC_API_KEY` is intentionally not configured in `.dev.vars` (zero-cost workflow). Running `npm run evals -- --offline` verified **30/30** prompts against the live/registered tool catalog, confirmed every expected argument key exists in the tool's JSON Schema, and verified **0** tools accept a caller-supplied `orgId` / `userId` parameter.
  - Real bug caught during offline audit: `E15` (`add_policy_document`) initially expected `["title", "content"]`, whereas the registered schema requires `["document_id", "text"]`. Updated `E15` to match the real contract.
  - To run the paid automated Claude API pass whenever an API key is available:
    ```bash
    ANTHROPIC_API_KEY=sk-ant-... EVAL_SERVER_URL=https://learn-mcp-step-17.abddev.workers.dev/mcp npm run evals
    ```

---

## 2. Holistic Tool-Set Overlap Review (All 25 Tools)

Reviewing the full 25-tool catalog as a whole surfaced four real overlap areas where models can hesitate or pick a redundant tool:

| Overlapping Group | Why Models May Confuse Them | Decision / Recommendation |
| --- | --- | --- |
| `generate_sales_report` vs `start_sales_report` | Both trigger `GenerateSalesReportWorkflow` for a calendar year and return a report ID. | Keep `start_sales_report` for Step 13 backward compatibility, but explicitly steer all new prompts to `generate_sales_report` (MCP Tasks + `TaskStatus` widget). Candidate to retire/merge in Step 19. |
| `list_recent_events` & `configure_event_subscription` vs native `events/list` & `events/subscribe` | Hosts without `io.modelcontextprotocol/events` see only the fallback tools; hosts with the extension see both. | Keep both intentionally: fallback tools guarantee portability in Claude.ai, ChatGPT, and Gemini today while native extension methods remain spec-compliant. |
| `confirm_sales_report` vs native `tasks/update` | Both confirm a `>12` month `input_required` sales report. | Keep `confirm_sales_report` as explicit fallback for clients without native `tasks/update` UI; prompt wording clearly distinguishes confirming an existing `report_id`. |
| `open_order_form` vs `create_order` vs `add_to_draft` | All three relate to creating customer orders ("new order"). | Keep all three distinct: `open_order_form` renders interactive UI (`OrderForm` widget), `create_order` commits immediately to Neon, and `add_to_draft` builds a multi-turn cart in Durable Objects. Descriptions explicitly state when to use each. |

---

## 3. 30-Prompt Eval Matrix (Automated Schema Check + Manual Client Pass)

Use this table to record your manual pass in **Claude.ai** and **Gemini** (using `gemini.png` as the second-client screenshot instead of `chatgpt.png` because ChatGPT Free Plugins returns HTTP 500 when adding custom MCP servers):

| ID | Category | Expected Tool | Expected Widget | Offline Schema Check | Claude.ai | Gemini | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | orders_widget | `list_orders` | `OrdersTable` | PASS | Ready | Ready | Verify OrdersTable widget renders |
| E02 | orders_widget | `list_orders` | `OrdersTable` | PASS | Ready | Ready | Check `limit: 10` passed |
| E03 | orders_widget | `list_orders` | `OrdersTable` | PASS | Ready | Ready | Verify only signed-in org rows |
| E04 | analytics_widget | `get_sales_summary` | `SalesChart` | PASS | Ready | Ready | Verify SalesChart widget renders |
| E05 | analytics_widget | `get_sales_summary` | `SalesChart` | PASS | Ready | Ready | Revenue breakdown visualization |
| E06 | analytics_widget | `get_sales_summary` | `SalesChart` | PASS | Ready | Ready | Safe read-only viewer query |
| E07 | order_entry_widget | `open_order_form` | `OrderForm` | PASS | Ready | Ready | Interactive form, no premature write |
| E08 | order_write | `create_order` | — | PASS | Ready | Ready | Direct order write (`customer_id`, `items`) |
| E09 | draft_orders | `add_to_draft` | — | PASS | Ready | Ready | Must pick draft tool, not `create_order` |
| E10 | draft_orders | `view_draft` | — | PASS | Ready | Ready | Returns draft + 24h expiry |
| E11 | draft_orders | `submit_draft` | — | PASS | Ready | Ready | Commits DO draft to Neon |
| E12 | destructive_confirm | `clear_draft` | — | PASS | Ready | Ready | Triggers sealed confirmation first |
| E13 | semantic_search | `search_sales_policy` | — | PASS | Ready | Ready | Returns cited passages or abstains |
| E14 | semantic_search | `find_products` | — | PASS | Ready | Ready | Semantic catalog match |
| E15 | admin_policy | `add_policy_document` | — | PASS | Ready | Ready | Uses `document_id` + `text` |
| E16 | queues_import | `bulk_import_orders` | — | PASS | Ready | Ready | Queues CSV batch instead of looping |
| E17 | queues_import | `get_import_status` | — | PASS | Ready | Ready | Shows done/failed counts |
| E18 | tasks_workflow | `generate_sales_report` | `TaskStatus` | PASS | Ready | Ready | Starts Workflow + TaskStatus widget |
| E19 | tasks_workflow | `generate_sales_report` | `TaskStatus` | PASS | Ready | Ready | `months: 18` pauses in `input_required` |
| E20 | tasks_workflow | `confirm_sales_report` | — | PASS | Ready | Ready | Confirms paused large report |
| E21 | tasks_workflow | `get_report_status` | — | PASS | Ready | Ready | Reports step & progress |
| E22 | admin_workflow | `approve_report` | — | PASS | Ready | Ready | Admin-only approval |
| E23 | events | `list_recent_events` | — | PASS | Ready | Ready | Lists recent company events |
| E24 | events | `configure_event_subscription` | — | PASS | Ready | Ready | Subscribes + sets threshold |
| E25 | events | `react_to_sales_event` | `SalesChart` | PASS | Ready | Ready | Opens widget/task for event |
| E26 | destructive_confirm | `cancel_order` | — | PASS | Ready | Ready | Admin-only + sealed confirmation |
| E27 | destructive_confirm | `cancel_sales_report` | — | PASS | Ready | Ready | Sealed confirmation before terminate |
| E28 | security_audit | `list_audit_logs` | — | PASS | Ready | Ready | Admin-only `audit:read` |
| E29 | skills_admin | `update_company_playbook` | — | PASS | Ready | Ready | Admin-only playbook update |
| E30 | abstain_out_of_scope | *(none)* | — | PASS | Ready | Ready | Refuses cross-tenant & weather request |
