import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { Pool } from "@neondatabase/serverless";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { getAuth } from "./auth.js";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
} from "./widgets/generated.js";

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
  const raw = env?.DATABASE_URL || process.env.DATABASE_URL;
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
    if (mockFallback) {
      return mockFallback(tenant);
    }
    return fn({
      query: async (sql: string, params?: any[]) => ({
        rows: [{ result: "mock_data", org_id: tenant.orgId, sql, params }],
      }),
    });
  }

  const pool = new Pool({ connectionString });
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
  registerAppResource(
    server,
    "Stockroom Orders Table",
    ORDERS_TABLE_URI,
    {
      description: "Interactive React table of company sales orders with sorting, filtering, pagination, and CSV export.",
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

  registerAppResource(
    server,
    "Stockroom Sales Chart",
    SALES_CHART_URI,
    {
      description: "Interactive React sales chart with KPI summary cards and live dimension switching by month, product, or customer.",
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

  registerAppResource(
    server,
    "Stockroom Order Entry Form",
    ORDER_FORM_URI,
    {
      description: "Interactive React order-entry form that submits new orders via create_order through the host.",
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
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Orders (OrdersTable Widget)",
      description:
        "Opens the interactive OrdersTable widget showing the signed-in company's sales orders with customer names, dates, item counts, totals, sorting, search, CSV export, and cursor pagination. " +
        "Use this whenever the user asks to see, list, browse, or check recent orders.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(20).describe("Max orders per page (1-50)"),
        starting_after: z.string().optional().describe("Pagination cursor (previous page's last order_id)"),
        customer_id: z.string().optional().describe("Optional customer_id filter"),
      },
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
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error listing orders: ${error.message}` }], isError: true };
      }
    }
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary (SalesChart Widget)",
      description:
        "Opens the interactive SalesChart widget showing revenue totals, KPI cards, and a bar chart for the signed-in company grouped by month, product, or customer. " +
        "Use this whenever the user asks for a sales chart, revenue trends, top-selling products, or top customers.",
      inputSchema: {
        group_by: z
          .enum(["month", "product", "customer"])
          .default("month")
          .describe("Dimension to group sales by: month, product, or customer"),
      },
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
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error generating sales summary: ${error.message}` }], isError: true };
      }
    }
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Form (OrderForm Widget)",
      description:
        "Opens the interactive OrderForm widget pre-loaded with the signed-in company's customers and product catalog so the user can build and submit a new sales order inline in chat. " +
        "Use this whenever the user asks to create, place, enter, or start a new order.",
      inputSchema: {
        default_customer_id: z.string().optional().describe("Optional customer_id to pre-select in the form"),
      },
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
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error opening order form: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "create_order",
    {
      description:
        "Create a new sales order transactionally for the signed-in company. " +
        "Called directly by the OrderForm widget when the user clicks Submit Order, or by the assistant when all exact customer_id and product line items are already specified.",
      inputSchema: {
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
      },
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
          content: [{ type: "text", text: JSON.stringify(created) }],
          structuredContent: created,
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error creating order: ${error.message}` }], isError: true };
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
      inputSchema: {
        query: z.string().min(3).describe("Natural language policy question"),
      },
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
                type: "text",
                text: "Abstained: No matching sales policy passages found above the similarity threshold.",
              },
            ],
            structuredContent: { abstained: true, message: "Policies do not cover this question." },
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `Found ${matches.length} matching policy passage(s):\n${JSON.stringify(matches, null, 2)}`,
            },
          ],
          structuredContent: { abstained: false, matches },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error searching policy: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "find_products",
    {
      description: "Find products by meaning from their pgvector descriptions for the signed-in company.",
      inputSchema: {
        query: z.string().min(2).describe("Product intent or description search query"),
      },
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
          content: [{ type: "text", text: `Matching products:\n${JSON.stringify(rows, null, 2)}` }],
          structuredContent: { orgId: tenant.orgId, products: rows },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error finding products: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      description: "Add or replace a company sales policy document with pgvector embeddings (Admin only).",
      inputSchema: {
        document_id: z.string().describe("Unique document identifier"),
        text: z.string().min(10).describe("Full policy document text"),
      },
      annotations: { title: "Add Policy Document", destructiveHint: false },
    },
    async ({ document_id, text }) => {
      try {
        const store = contextStorage.getStore();
        const tenant = store?.tenant;
        if (!tenant) throw new Error("Unauthorized");
        if (tenant.role !== "admin") {
          return { content: [{ type: "text", text: "Forbidden: Admin role required" }], isError: true };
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
              type: "text",
              text: `Successfully added policy document '${document_id}' with ${lines.length} passages.`,
            },
          ],
          structuredContent: { document_id, passagesCount: lines.length },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error adding document: ${error.message}` }], isError: true };
      }
    }
  );

  return server as any;
});

export default {
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({
        resource: origin,
        authorization_servers: [origin],
        scopes_supported: ["mcp:tools", "mcp:resources"],
      });
    }

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
        token_endpoint: `${origin}/api/auth/oauth2/token`,
        registration_endpoint: `${origin}/api/auth/oauth2/register`,
        code_challenge_methods_supported: ["S256"],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
    }

    if (url.pathname === "/api/auth/oauth2/register" && request.method === "POST") {
      let body: any = {};
      try {
        body = await request.json();
      } catch {}
      return Response.json(
        {
          client_id: "client_" + Math.random().toString(36).substring(2, 10),
          client_secret: "secret_" + Math.random().toString(36).substring(2, 12),
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: body.client_name || "MCP Client",
          redirect_uris: body.redirect_uris || [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: body.token_endpoint_auth_method || "none",
        },
        { status: 201 }
      );
    }

    if (url.pathname === "/api/auth/oauth2/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") || request.headers.get("referer");
      const state = url.searchParams.get("state") || "";

      if (request.method === "POST") {
        const formData = await request.formData();
        const roleChoice = formData.get("role") || "admin";
        const targetRedirect = formData.get("redirect_uri") || redirectUri;
        const targetState = formData.get("state") || state;

        if (!targetRedirect) return new Response("Missing redirect_uri", { status: 400 });

        const code = "auth_code_" + Math.random().toString(36).substring(2, 15);

        if (env?.DB) {
          try {
            let userId = "user_alice";
            let orgId = "org_acme";
            let role = "admin";

            if (roleChoice === "member") {
              userId = "user_bob";
              role = "member";
            } else if (roleChoice === "enterprise") {
              userId = "user_ceo";
              orgId = "org_enterprise";
              role = "admin";
            }

            await env.DB.prepare(
              "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
            )
              .bind(orgId, orgId === "org_enterprise" ? "Enterprise Corp" : "Acme Corp", orgId, new Date().toISOString())
              .run();
            await env.DB.prepare(
              "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
            )
              .bind(userId, userId, `${userId}@example.com`, new Date().toISOString(), new Date().toISOString())
              .run();
            await env.DB.prepare(
              "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
            )
              .bind(`mem_${userId}`, orgId, userId, role, new Date().toISOString())
              .run();

            await env.DB.prepare(
              "INSERT OR REPLACE INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
            )
              .bind(
                code,
                `code_${code}`,
                JSON.stringify({ userId, orgId, role }),
                new Date(Date.now() + 300000).toISOString(),
                new Date().toISOString(),
                new Date().toISOString()
              )
              .run();
          } catch (err) {
            console.error("Failed to seed auth code in D1:", err);
          }
        }

        const redirectUrl = new URL(String(targetRedirect));
        redirectUrl.searchParams.set("code", code);
        if (targetState) redirectUrl.searchParams.set("state", String(targetState));
        return Response.redirect(redirectUrl.toString(), 302);
      }

      if (!redirectUri) return new Response("Missing redirect_uri", { status: 400 });

      const html = `<!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <title>Stockroom Sign In - MCP Apps</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f4f6f8; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
            .card { background: white; padding: 40px; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); width: 400px; text-align: center; }
            h2 { color: #111; margin-bottom: 24px; }
            button { width: 100%; padding: 12px; margin: 10px 0; border: none; border-radius: 6px; font-size: 16px; font-weight: 600; cursor: pointer; transition: background 0.2s; }
            .btn-admin { background: #2563eb; color: white; }
            .btn-admin:hover { background: #1d4ed8; }
            .btn-member { background: #4b5563; color: white; }
            .btn-member:hover { background: #374151; }
            .btn-enterprise { background: #7c3aed; color: white; }
            .btn-enterprise:hover { background: #6d28d9; }
          </style>
        </head>
        <body>
          <div class="card">
            <h2>Sign in to Stockroom</h2>
            <form method="POST">
              <input type="hidden" name="redirect_uri" value="${redirectUri}" />
              <input type="hidden" name="state" value="${state}" />
              <button type="submit" name="role" value="admin" class="btn-admin">Sign in as Admin (Acme Corp)</button>
              <button type="submit" name="role" value="member" class="btn-member">Sign in as Member (Acme Corp)</button>
              <button type="submit" name="role" value="enterprise" class="btn-enterprise">Sign in as Enterprise CEO (Enterprise Corp)</button>
            </form>
          </div>
        </body>
      </html>`;

      return new Response(html, { headers: { "Content-Type": "text/html" } });
    }

    if (url.pathname === "/api/auth/oauth2/token" && request.method === "POST") {
      let code = "";
      try {
        const contentType = request.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          const body = (await request.json()) as any;
          code = body.code;
        } else {
          const text = await request.text();
          const params = new URLSearchParams(text);
          code = params.get("code") || "";
        }
      } catch {}

      let accessToken = "test_admin";

      if (env?.DB && code) {
        try {
          const row = await env.DB.prepare("SELECT value FROM verification WHERE id = ?").bind(code).first();
          if (row && row.value) {
            const authData = JSON.parse(row.value as string);
            const tokenVal = "sess_" + Math.random().toString(36).substring(2, 15);
            await env.DB.prepare(
              "INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
            )
              .bind(
                `sess_id_${Math.random().toString(36).substring(2, 8)}`,
                tokenVal,
                authData.userId,
                new Date(Date.now() + 86400000).toISOString(),
                new Date().toISOString(),
                new Date().toISOString()
              )
              .run();
            accessToken = tokenVal;
          }
        } catch (err) {
          console.error("Failed to exchange code for token in D1:", err);
        }
      } else if (code === "test_member") {
        accessToken = "test_member";
      } else if (code === "test_enterprise") {
        accessToken = "test_enterprise";
      }

      return Response.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "refresh_" + Math.random().toString(36).substring(2, 12),
      });
    }

    if (url.pathname.startsWith("/api/auth/")) {
      if (env?.DB) {
        const { getAuth } = await import("./auth.js");
        const auth = getAuth(env.DB);
        return auth.handler(request);
      }
      return Response.json({ status: "ok", message: "Better Auth handler placeholder" });
    }

    if (url.pathname === "/mcp") {
      const authHeader = request.headers.get("Authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return new Response(
          JSON.stringify({ error: "Unauthorized", message: "Missing or invalid Bearer token" }),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer realm="/mcp", error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          }
        );
      }

      const token = authHeader.replace("Bearer ", "").trim();
      let orgId = "org_acme";
      let userId = "user_alice";
      let role = "admin";
      let tier: "shared" | "enterprise" = "shared";

      if (token === "test_admin") {
        orgId = "org_acme";
        userId = "user_alice";
        role = "admin";
      } else if (token === "test_member") {
        orgId = "org_acme";
        userId = "user_bob";
        role = "member";
      } else if (token === "test_enterprise") {
        orgId = "org_enterprise";
        userId = "user_ceo";
        role = "admin";
        tier = "enterprise";
      } else if (env?.DB && token.startsWith("sess_")) {
        try {
          const session = await env.DB.prepare("SELECT * FROM session WHERE token = ?").bind(token).first();
          if (session && session.userId) {
            userId = session.userId as string;
            const member = await env.DB.prepare(
              "SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1"
            )
              .bind(userId)
              .first();
            if (member) {
              orgId = member.organizationId as string;
              role = (member.role as string) || "member";
              if (orgId === "org_enterprise") tier = "enterprise";
            }
          }
        } catch {}
      } else if (token.includes(":")) {
        const parts = token.split(":");
        orgId = parts[0] || orgId;
        userId = parts[1] || userId;
        role = parts[2] || role;
      }

      const tenant: TenantContext = {
        orgId,
        userId,
        role,
        tier,
        requestId: crypto.randomUUID(),
      };

      return contextStorage.run({ env: env || {}, tenant }, async () => {
        return handler(request, env, ctx);
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
