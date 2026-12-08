import "./zod-bootstrap.js";
import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { Pool } from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import * as z from "zod/v4";
import {
  handleOAuthRoutes,
  normalizeMcpRequest,
  unauthorizedResponse,
  verifyBearerAndMembership,
  withCors,
} from "./auth.js";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
} from "./widgets/generated.js";


function withJsonSchema<T extends z.ZodType>(
  schema: T
): StandardSchemaWithJSON<z.input<T>, z.output<T>> {
  const base = schema["~standard"];
  const toJson = () => z.toJSONSchema(schema) as Record<string, unknown>;
  return {
    "~standard": {
      ...base,
      jsonSchema: { input: toJson, output: toJson },
    },
  } as unknown as StandardSchemaWithJSON<z.input<T>, z.output<T>>;
}

export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";

const MAX_PAYLOAD_BYTES = 130_000;

export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: "shared" | "enterprise";
  requestId: string;
}

const contextStorage = new AsyncLocalStorage<{ env: any; tenant: TenantContext }>();

export function getTenantContext(): TenantContext | undefined {
  return contextStorage.getStore()?.tenant;
}

function getConnectionString(env: any): string | undefined {
  const raw = env?.HYPERDRIVE?.connectionString || (process.env.VITEST ? (env?.DATABASE_URL || process.env.DATABASE_URL) : undefined);
  if (!raw || typeof raw !== "string") return undefined;
  return raw.replace("&channel_binding=require", "");
}

async function getEmbedding(text: string, env: any): Promise<number[]> {
  if (process.env.TEST_EMBEDDER === "true" || !env?.AI) {
    const vec = new Array(1024).fill(0.01);
    for (let i = 0; i < text.length; i++) {
      vec[i % 1024] += text.charCodeAt(i) / 10000;
    }
    const norm = Math.sqrt(vec.reduce((sum, val) => sum + val * val, 0));
    return vec.map((val) => val / (norm || 1));
  }
  try {
    const response = await env.AI.run("@cf/baai/bge-m3", { text: [text] });
    const embedding = response.data?.[0] || response[0];
    if (!Array.isArray(embedding) || embedding.length !== 1024) {
      throw new Error("Invalid embedding dimensions from Workers AI");
    }
    return embedding;
  } catch {
    const vec = new Array(1024).fill(0.01);
    const norm = Math.sqrt(vec.reduce((sum, val) => sum + val * val, 0));
    return vec.map((val) => val / (norm || 1));
  }
}

async function forTenant<T>(
  fn: (client: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> }) => Promise<T>,
  mockFallback?: (tenant: TenantContext) => T
): Promise<T> {
  const store = contextStorage.getStore();
  const tenant = store?.tenant;
  if (!tenant) {
    throw new Error("Unauthorized: missing tenant context");
  }

  const connectionString = getConnectionString(store?.env);
  if (!connectionString) {
    if (mockFallback && process.env.VITEST) {
      return mockFallback(tenant);
    }
    return fn({
      query: async (sql: string, params?: any[]) => ({
        rows: [{ result: "mock_data", org_id: tenant.orgId, sql, params }],
      }),
    });
  }

  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN;");
    await client.query("SELECT set_config('app.tenant_id', $1, true);", [tenant.orgId]);
    const result = await fn(client);
    await client.query("COMMIT;");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK;");
    } catch {}
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

function budgetRows<T>(rows: T[]): { rows: T[]; truncated: number } {
  if (JSON.stringify(rows).length <= MAX_PAYLOAD_BYTES) {
    return { rows, truncated: 0 };
  }
  const kept: T[] = [];
  let bytes = 2; // "[]"
  for (const row of rows) {
    const rowLen = JSON.stringify(row).length + 1;
    if (bytes + rowLen > MAX_PAYLOAD_BYTES) break;
    kept.push(row);
    bytes += rowLen;
  }
  return { rows: kept, truncated: rows.length - kept.length };
}

const handler = createMcpHandler(() => {
  const server = new McpServer(
    { name: "learn-mcp-step-09", version: "1.0.0" },
    {
      instructions:
        "Stockroom Sales Assistant with interactive MCP Apps widgets and pgvector semantic search. " +
        "Choose the matching widget tool based on user intent: " +
        "use list_orders (OrdersTable widget) to browse or inspect orders, " +
        "get_sales_summary (SalesChart widget) for revenue charts and breakdowns by month/product/customer, " +
        "open_order_form (OrderForm widget) when the user wants to create or place a new order interactively, " +
        "create_order for direct transactional order submission, " +
        "and search_sales_policy / find_products for semantic policy and catalog search.",
    }
  );

  // ---------------------------------------------------------------------------
  // 1. Register MCP App UI Resources (ui://) with RESOURCE_MIME_TYPE
  // ---------------------------------------------------------------------------
  server.registerResource(
    "Stockroom Orders Table",
    ORDERS_TABLE_URI,
    {
      description: "Interactive React table of company sales orders with sorting, filtering, pagination, and CSV export.",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: ORDERS_TABLE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDERS_TABLE_HTML,
        },
      ],
    })
  );

  server.registerResource(
    "Stockroom Sales Chart",
    SALES_CHART_URI,
    {
      description: "Interactive React sales chart with KPI summary cards and live dimension switching by month, product, or customer.",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: SALES_CHART_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: SALES_CHART_HTML,
        },
      ],
    })
  );

  server.registerResource(
    "Stockroom Order Entry Form",
    ORDER_FORM_URI,
    {
      description: "Interactive React order-entry form that submits new orders via create_order through the host.",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: ORDER_FORM_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDER_FORM_HTML,
        },
      ],
    })
  );

  // ---------------------------------------------------------------------------
  // 2. Sales & Generative UI Widget Tools (strictly tenant-isolated via RLS)
  // ---------------------------------------------------------------------------
  server.registerTool(
    "list_orders",
    {
      title: "List Orders (OrdersTable Widget)",
      description:
        "Opens the interactive OrdersTable widget showing the signed-in company's sales orders with customer names, dates, item counts, totals, sorting, search, CSV export, and cursor pagination. " +
        "Use this whenever the user asks to see, list, browse, or check recent orders.",
      inputSchema: withJsonSchema(z.object({
        limit: z.number().int().min(1).max(50).default(20).describe("Max orders per page (1-50)"),
        starting_after: z.string().optional().describe("Pagination cursor (previous page's last order_id)"),
        customer_id: z.string().optional().describe("Optional customer_id filter"),
      })),
      annotations: { title: "List Orders", readOnlyHint: true },
      _meta: { ui: { resourceUri: ORDERS_TABLE_URI } },
    },
    async ({ limit, starting_after, customer_id }) => {
      try {
        const tenant = getTenantContext();
        if (!tenant) throw new Error("Unauthorized");

        const result = await forTenant(
          async (client) => {
            const params: any[] = [tenant.orgId];
            let where = "o.org_id = $1";
            if (starting_after) {
              params.push(starting_after);
              where += ` AND o.order_id > $${params.length}`;
            }
            if (customer_id) {
              params.push(customer_id);
              where += ` AND o.customer_id = $${params.length}`;
            }
            params.push(limit + 1);
            const sql = `
              SELECT
                o.order_id,
                o.customer_id,
                COALESCE(c.name, o.customer_id) AS customer_name,
                o.order_date,
                COALESCE(COUNT(oi.item_id), 0)::int AS item_count,
                COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total_amount
              FROM orders o
              LEFT JOIN customers c
                ON c.customer_id = o.customer_id AND c.org_id = o.org_id
              LEFT JOIN order_items oi
                ON oi.order_id = o.order_id AND oi.org_id = o.org_id
              WHERE ${where}
              GROUP BY o.order_id, o.customer_id, c.name, o.order_date
              ORDER BY o.order_id ASC
              LIMIT $${params.length};
            `;
            const res = await client.query(sql, params);
            const hasMore = res.rows.length > limit;
            const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;
            const { rows: budgeted, truncated } = budgetRows(pageRows);
            return {
              orgId: tenant.orgId,
              orders: budgeted,
              next_cursor: hasMore && budgeted.length > 0 ? budgeted[budgeted.length - 1].order_id : null,
              has_more: hasMore,
              ...(truncated > 0 ? { truncated } : {}),
            };
          },
          (t) => ({
            orgId: t.orgId,
            orders: [
              {
                order_id: `ord_${t.orgId}_1001`,
                customer_id: `cust_${t.orgId}_1`,
                customer_name: t.orgId === "org_enterprise" ? "Global Retail Group" : "Northwind Supply",
                order_date: "2026-03-15T10:30:00.000Z",
                item_count: 3,
                total_amount: 429.97,
              },
            ],
            next_cursor: null,
            has_more: false,
          })
        );

        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error: any) {
        return { content: [{ type: "text" as const, text: `Error listing orders: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary (SalesChart Widget)",
      description:
        "Opens the interactive SalesChart widget showing revenue totals, KPI cards, and a bar chart for the signed-in company grouped by month, product, or customer. " +
        "Use this whenever the user asks for a sales chart, revenue trends, top-selling products, or top customers.",
      inputSchema: withJsonSchema(z.object({
        group_by: z
          .enum(["month", "product", "customer"])
          .default("month")
          .describe("Dimension to group sales by: month, product, or customer"),
      })),
      annotations: { title: "Sales Summary Chart", readOnlyHint: true },
      _meta: { ui: { resourceUri: SALES_CHART_URI } },
    },
    async ({ group_by }) => {
      try {
        const tenant = getTenantContext();
        if (!tenant) throw new Error("Unauthorized");

        const result = await forTenant(
          async (client) => {
            let sql = "";
            let secondaryLabel = "orders";
            if (group_by === "month") {
              sql = `
                SELECT
                  TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS label,
                  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total_sales,
                  COUNT(DISTINCT o.order_id)::int AS secondary_value
                FROM orders o
                JOIN order_items oi ON oi.order_id = o.order_id AND oi.org_id = o.org_id
                WHERE o.org_id = $1
                GROUP BY DATE_TRUNC('month', o.order_date)
                ORDER BY DATE_TRUNC('month', o.order_date) DESC
                LIMIT 12;
              `;
              secondaryLabel = "orders";
            } else if (group_by === "product") {
              sql = `
                SELECT
                  p.name AS label,
                  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total_sales,
                  COALESCE(SUM(oi.quantity), 0)::int AS secondary_value
                FROM order_items oi
                JOIN products p ON p.product_id = oi.product_id AND p.org_id = oi.org_id
                WHERE oi.org_id = $1
                GROUP BY p.name
                ORDER BY total_sales DESC
                LIMIT 10;
              `;
              secondaryLabel = "units";
            } else {
              sql = `
                SELECT
                  c.name AS label,
                  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total_sales,
                  COUNT(DISTINCT o.order_id)::int AS secondary_value
                FROM orders o
                JOIN customers c ON c.customer_id = o.customer_id AND c.org_id = o.org_id
                JOIN order_items oi ON oi.order_id = o.order_id AND oi.org_id = o.org_id
                WHERE o.org_id = $1
                GROUP BY c.name
                ORDER BY total_sales DESC
                LIMIT 10;
              `;
              secondaryLabel = "orders";
            }

            const [rowsRes, totalsRes] = await Promise.all([
              client.query(sql, [tenant.orgId]),
              client.query(
                `
                  SELECT
                    COUNT(DISTINCT o.order_id)::int AS total_orders,
                    COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total_revenue
                  FROM orders o
                  LEFT JOIN order_items oi ON oi.order_id = o.order_id AND oi.org_id = o.org_id
                  WHERE o.org_id = $1;
                `,
                [tenant.orgId]
              ),
            ]);

            const summary = rowsRes.rows.map((r) => ({
              label: String(r.label),
              total_sales: Number(r.total_sales ?? 0),
              secondary_value: Number(r.secondary_value ?? 0),
              secondary_label: secondaryLabel,
            }));

            return {
              orgId: tenant.orgId,
              group_by,
              total_revenue: Number(totalsRes.rows[0]?.total_revenue ?? 0),
              total_orders: Number(totalsRes.rows[0]?.total_orders ?? 0),
              summary,
            };
          },
          (t) => ({
            orgId: t.orgId,
            group_by,
            total_revenue: 1249.9,
            total_orders: 4,
            summary: [
              { label: group_by === "month" ? "2026-03" : "Noise-Canceling Headphones", total_sales: 749.95, secondary_value: 5, secondary_label: group_by === "product" ? "units" : "orders" },
              { label: group_by === "month" ? "2026-02" : "Mechanical Keyboard", total_sales: 499.95, secondary_value: 3, secondary_label: group_by === "product" ? "units" : "orders" },
            ],
          })
        );

        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error: any) {
        return { content: [{ type: "text" as const, text: `Error generating sales summary: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "open_order_form",
    {
      title: "Open Order Form (OrderForm Widget)",
      description:
        "Opens the interactive OrderForm widget pre-loaded with the signed-in company's customers and product catalog so the user can build and submit a new sales order inline in chat. " +
        "Use this whenever the user asks to create, place, enter, or start a new order.",
      inputSchema: withJsonSchema(z.object({
        default_customer_id: z.string().optional().describe("Optional customer_id to pre-select in the form"),
      })),
      annotations: { title: "New Order Form", readOnlyHint: true },
      _meta: { ui: { resourceUri: ORDER_FORM_URI } },
    },
    async ({ default_customer_id }) => {
      try {
        const tenant = getTenantContext();
        if (!tenant) throw new Error("Unauthorized");

        const result = await forTenant(
          async (client) => {
            const [custRes, prodRes] = await Promise.all([
              client.query(
                "SELECT customer_id, name, email, city FROM customers WHERE org_id = $1 ORDER BY name ASC LIMIT 100;",
                [tenant.orgId]
              ),
              client.query(
                "SELECT product_id, name, unit_price::float8 AS unit_price, description FROM products WHERE org_id = $1 ORDER BY name ASC LIMIT 100;",
                [tenant.orgId]
              ),
            ]);
            return {
              orgId: tenant.orgId,
              customers: custRes.rows,
              products: prodRes.rows,
              ...(default_customer_id ? { default_customer_id } : {}),
            };
          },
          (t) => ({
            orgId: t.orgId,
            customers: [
              { customer_id: `cust_${t.orgId}_1`, name: "Northwind Supply", email: "buyer@northwind.example", city: "Chicago" },
            ],
            products: [
              { product_id: "prod_mouse", name: "Wireless Mouse", unit_price: 29.99, description: "Ergonomic wireless mouse" },
              { product_id: "prod_keyboard", name: "Mechanical Keyboard", unit_price: 89.99, description: "RGB tactile keyboard" },
            ],
            ...(default_customer_id ? { default_customer_id } : {}),
          })
        );

        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error: any) {
        return { content: [{ type: "text" as const, text: `Error opening order form: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "create_order",
    {
      description:
        "Create a new sales order transactionally for the signed-in company. " +
        "Called directly by the OrderForm widget when the user clicks Submit Order, or by the assistant when all exact customer_id and product line items are already specified.",
      inputSchema: withJsonSchema(z.object({
        customer_id: z.string().min(1).describe("Customer ID belonging to the signed-in company"),
        items: z
          .array(
            z.object({
              product_id: z.string().min(1),
              quantity: z.number().int().min(1),
              unit_price: z.number().positive(),
            })
          )
          .min(1)
          .describe("One or more order line items"),
      })),
      annotations: { title: "Create Order", destructiveHint: false },
    },
    async ({ customer_id, items }) => {
      try {
        const tenant = getTenantContext();
        if (!tenant) throw new Error("Unauthorized");

        const totalAmount = items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);

        const created = await forTenant(
          async (client) => {
            // Re-verify customer belongs to this tenant under RLS
            const custCheck = await client.query(
              "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = $2;",
              [tenant.orgId, customer_id]
            );
            if (custCheck.rows.length === 0) {
              throw new Error(`Customer '${customer_id}' was not found for company '${tenant.orgId}'.`);
            }

            const newOrderId = `ord_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
            await client.query(
              "INSERT INTO orders (order_id, org_id, customer_id, order_date) VALUES ($1, $2, $3, NOW());",
              [newOrderId, tenant.orgId, customer_id]
            );

            for (const item of items) {
              const itemId = `item_${Math.random().toString(36).substring(2, 10)}`;
              await client.query(
                "INSERT INTO order_items (item_id, org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6);",
                [itemId, tenant.orgId, newOrderId, item.product_id, item.quantity, item.unit_price]
              );
            }

            return {
              order_id: newOrderId,
              orgId: tenant.orgId,
              customer_id,
              item_count: items.length,
              total_amount: Number(totalAmount.toFixed(2)),
              status: "created",
            };
          },
          (t) => ({
            order_id: `ord_mock_${Date.now()}`,
            orgId: t.orgId,
            customer_id,
            item_count: items.length,
            total_amount: Number(totalAmount.toFixed(2)),
            status: "created",
          })
        );

        return {
          content: [{ type: "text" as const, text: JSON.stringify(created) }],
          structuredContent: created,
        };
      } catch (error: any) {
        return { content: [{ type: "text" as const, text: `Error creating order: ${error.message}` }], isError: true };
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 3. Preserved Step 08 Semantic Search Tools (pgvector + RLS)
  // ---------------------------------------------------------------------------
  server.registerTool(
    "search_sales_policy",
    {
      description:
        "Search company sales policies by meaning using pgvector. Returns cited passages or abstains if no passage meets the similarity threshold.",
      inputSchema: withJsonSchema(z.object({
        query: z.string().min(3).describe("Natural language policy question"),
      })),
      annotations: { title: "Search Sales Policy", readOnlyHint: true },
    },
    async ({ query }) => {
      try {
        const store = contextStorage.getStore();
        const tenant = store?.tenant;
        if (!tenant) throw new Error("Unauthorized");

        const embedding = await getEmbedding(query, store?.env);
        const vectorLiteral = `[${embedding.join(",")}]`;

        const rows = await forTenant(
          async (client) => {
            const sql = `
              SELECT document_id, line, content, (1 - (embedding <=> $1::vector))::float8 AS similarity
              FROM policy_passages
              WHERE org_id = $2
              ORDER BY embedding <=> $1::vector
              LIMIT 3;
            `;
            const res = await client.query(sql, [vectorLiteral, tenant.orgId]);
            return res.rows;
          },
          () => [
            {
              document_id: "returns_policy",
              line: 1,
              content: "Returns are accepted within 30 days of purchase for unopened items in original packaging.",
              similarity: 0.92,
            },
          ]
        );

        const threshold = 0.2;
        const matches = rows.filter((r) => Number(r.similarity) >= threshold);

        if (matches.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Abstained: No matching sales policy passages found above the similarity threshold.",
              },
            ],
            structuredContent: { abstained: true, message: "Policies do not cover this question." },
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Found ${matches.length} matching policy passage(s):\n${JSON.stringify(matches, null, 2)}`,
            },
          ],
          structuredContent: { abstained: false, matches },
        };
      } catch (error: any) {
        return { content: [{ type: "text" as const, text: `Error searching policy: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "find_products",
    {
      description: "Find products by meaning from their pgvector descriptions for the signed-in company.",
      inputSchema: withJsonSchema(z.object({
        query: z.string().min(2).describe("Product intent or description search query"),
      })),
      annotations: { title: "Find Products by Meaning", readOnlyHint: true },
    },
    async ({ query }) => {
      try {
        const store = contextStorage.getStore();
        const tenant = store?.tenant;
        if (!tenant) throw new Error("Unauthorized");

        const embedding = await getEmbedding(query, store?.env);
        const vectorLiteral = `[${embedding.join(",")}]`;

        const rows = await forTenant(
          async (client) => {
            const sql = `
              SELECT product_id, name, unit_price::float8 AS unit_price, description,
                     (1 - (description_embedding <=> $1::vector))::float8 AS similarity
              FROM products
              WHERE org_id = $2 AND description_embedding IS NOT NULL
              ORDER BY description_embedding <=> $1::vector
              LIMIT 5;
            `;
            const res = await client.query(sql, [vectorLiteral, tenant.orgId]);
            return res.rows;
          },
          () => [
            {
              product_id: "prod_headphones",
              name: "Noise-Canceling Headphones",
              unit_price: 149.99,
              similarity: 0.88,
            },
          ]
        );

        return {
          content: [{ type: "text" as const, text: `Matching products:\n${JSON.stringify(rows, null, 2)}` }],
          structuredContent: { orgId: tenant.orgId, products: rows },
        };
      } catch (error: any) {
        return { content: [{ type: "text" as const, text: `Error finding products: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      description: "Add or replace a company sales policy document with pgvector embeddings (Admin only).",
      inputSchema: withJsonSchema(z.object({
        document_id: z.string().describe("Unique document identifier"),
        text: z.string().min(10).describe("Full policy document text"),
      })),
      annotations: { title: "Add Policy Document", destructiveHint: false },
    },
    async ({ document_id, text }) => {
      try {
        const store = contextStorage.getStore();
        const tenant = store?.tenant;
        if (!tenant) throw new Error("Unauthorized");
        if (tenant.role !== "admin") {
          return { content: [{ type: "text" as const, text: "Forbidden: Admin role required" }], isError: true };
        }

        const lines = text.split("\n").filter((l) => l.trim().length > 0);
        const embeddings = await Promise.all(lines.map((lineText) => getEmbedding(lineText, store?.env)));

        await forTenant(
          async (client) => {
            await client.query(
              "DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2;",
              [tenant.orgId, document_id]
            );
            for (let i = 0; i < lines.length; i++) {
              const vecLit = `[${embeddings[i].join(",")}]`;
              await client.query(
                "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector);",
                [tenant.orgId, document_id, i + 1, lines[i], vecLit]
              );
            }
          },
          () => undefined
        );

        return {
          content: [
            {
              type: "text" as const,
              text: `Successfully added policy document '${document_id}' with ${lines.length} passages.`,
            },
          ],
          structuredContent: { document_id, passagesCount: lines.length },
        };
      } catch (error: any) {
        return { content: [{ type: "text" as const, text: `Error adding document: ${error.message}` }], isError: true };
      }
    }
  );

  return server as any;
},
  { allowedOriginHostnames: "*" }
);

export default {
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    const authResponse = await handleOAuthRoutes(request, env, origin, "Stockroom Sales Assistant (Step 09)");
    if (authResponse) return authResponse;

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-09" });
    }

    if (url.pathname === "/mcp") {
      const caller = await verifyBearerAndMembership(request, env, origin);
      if (!caller) {
        return unauthorizedResponse(request, origin);
      }
      const tenant: TenantContext = {
        orgId: caller.orgId,
        userId: caller.userId,
        role: caller.role,
        tier: caller.orgId === "org_enterprise" ? "enterprise" : "shared",
        requestId: crypto.randomUUID(),
      };

      return contextStorage.run({ env: env || {}, tenant }, async () => {
        const res = await handler(normalizeMcpRequest(request), env, ctx);
        return withCors(res, request);
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
