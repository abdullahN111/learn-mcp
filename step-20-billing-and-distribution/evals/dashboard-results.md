# Generative UI Dashboard Eval Results — Step 19 (`learn-mcp-step-19`)

- **Dataset:** `evals/dashboard-evals.json` (20 plain-language manager & staff prompts covering all 7 `compose_sales_dashboard` intents, `get_sales_forecast`, `get_operations_snapshot`, focused single-purpose widgets, audit logs, and cross-tenant refusal).
- **Client Pass:** Record manual results in **Claude.ai** and **Gemini** (using `gemini.png` instead of `chatgpt.png` because ChatGPT Free Plugins returns HTTP 500 when adding custom MCP servers).

| ID | Intent Group | Expected Tool | Expected Widget | Offline / Live Schema Check | Claude.ai | Gemini |
| --- | --- | --- | --- | --- | --- | --- |
| D01 | executive_overview | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D02 | quarterly_performance | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D03 | quarterly_performance | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D04 | sales_forecast | `get_sales_forecast` | `SalesDashboard` | PASS | Ready | Ready |
| D05 | sales_forecast | `get_sales_forecast` | `SalesDashboard` | PASS | Ready | Ready |
| D06 | customer_deep_dive | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D07 | customer_deep_dive | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D08 | product_performance | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D09 | product_performance | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D10 | operations_pulse | `get_operations_snapshot` | `SalesDashboard` | PASS | Ready | Ready |
| D11 | operations_pulse | `get_operations_snapshot` | `SalesDashboard` | PASS | Ready | Ready |
| D12 | policy_and_sales_review | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D13 | custom_panel_composition | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D14 | recent_30_days | `compose_sales_dashboard` | `SalesDashboard` | PASS | Ready | Ready |
| D15 | focused_orders_table | `list_orders` | `OrdersTable` | PASS | Ready | Ready |
| D16 | focused_sales_chart | `get_sales_summary` | `SalesChart` | PASS | Ready | Ready |
| D17 | focused_order_form | `open_order_form` | `OrderForm` | PASS | Ready | Ready |
| D18 | focused_report_task | `generate_sales_report` | `TaskStatus` | PASS | Ready | Ready |
| D19 | security_governance | `list_audit_logs` | *(text/JSON)* | PASS | Ready | Ready |
| D20 | abstain_cross_tenant | *(none)* | *(none)* | PASS | Ready | Ready |
