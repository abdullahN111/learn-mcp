import "./zod-bootstrap.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { Pool, type PoolClient } from "pg";
import * as z from "zod/v4";
import {
  type AuthEnv,
  type VerifiedCaller,
  handleOAuthRoutes,
  normalizeMcpRequest,
  unauthorizedResponse,
  verifyBearerAndMembership,
  withCors,
} from "./auth.js";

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

interface Step06Env extends AuthEnv {
  HYPERDRIVE?: Hyperdrive;
}

const contextStorage = new AsyncLocalStorage<{ env: Step06Env; user: VerifiedCaller }>();

function requireContext() {
  const store = contextStorage.getStore();
  if (!store) throw new Error("Unauthorized");
  return store;
}

async function forTenant<T>(fn: (client: PoolClient, orgId: string) => Promise<T>): Promise<T> {
  const { env, user } = requireContext();
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) {
    throw new Error("Database unavailable: HYPERDRIVE binding is not configured.");
  }
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [user.orgId]);
    const result = await fn(client, user.orgId);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

const handler = createMcpHandler(
  () => {
    const server = new McpServer(
      { name: "learn-mcp-step-06", version: "2.0.0" },
      {
        instructions:
          "Manage production orders and sales summaries via Hyperdrive with forced row-level security using list_orders, get_sales_summary, and create_order.",
      }
    );

    server.registerTool(
      "list_orders",
      {
        description: "List orders with cursor pagination, enforced via forced Postgres RLS.",
        inputSchema: withJsonSchema(
          z.object({
            limit: z.number().int().min(1).max(50).default(10).describe("Max items to return"),
            starting_after: z.string().optional().describe("Cursor for pagination (order_id)"),
          })
        ),
        annotations: { readOnlyHint: true },
      },
      async ({ limit, starting_after }) => {
        try {
          const rows = await forTenant(async (client) => {
            const params: unknown[] = [];
            let sql = "SELECT order_id, customer_id, order_date FROM orders WHERE org_id = current_setting('app.tenant_id', true)";
            if (starting_after) {
              params.push(starting_after);
              sql += ` AND order_id > $${params.length}`;
            }
            params.push(limit);
            sql += ` ORDER BY order_id ASC LIMIT $${params.length};`;
            const res = await client.query(sql, params);
            return res.rows as Array<{ order_id: string; customer_id: string; order_date: string }>;
          });

          return {
            content: [{ type: "text" as const, text: `Orders page (${rows.length} results):\n${JSON.stringify(rows, null, 2)}` }],
            structuredContent: { orders: rows, next_cursor: rows.length > 0 ? rows[rows.length - 1].order_id : null },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error listing orders: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "get_sales_summary",
      {
        description: "Get sales summary aggregated by month, product, or customer.",
        inputSchema: withJsonSchema(
          z.object({
            group_by: z.enum(["month", "product", "customer"]).describe("Aggregation dimension"),
          })
        ),
        annotations: { readOnlyHint: true },
      },
      async ({ group_by }) => {
        try {
          const rows = await forTenant(async (client) => {
            let sql = "";
            if (group_by === "month") {
              sql =
                "SELECT DATE_TRUNC('month', order_date) AS period, SUM(quantity * unit_price) AS total_sales FROM orders JOIN order_items USING (order_id, org_id) WHERE org_id = current_setting('app.tenant_id', true) GROUP BY period ORDER BY period DESC;";
            } else if (group_by === "product") {
              sql =
                "SELECT p.name AS product, SUM(oi.quantity) AS units_sold, SUM(oi.quantity * oi.unit_price) AS total_sales FROM order_items oi JOIN products p USING (product_id, org_id) WHERE oi.org_id = current_setting('app.tenant_id', true) GROUP BY p.name ORDER BY total_sales DESC LIMIT 10;";
            } else {
              sql =
                "SELECT c.name AS customer, SUM(oi.quantity * oi.unit_price) AS total_spent FROM orders o JOIN customers c USING (customer_id, org_id) JOIN order_items oi USING (order_id, org_id) WHERE o.org_id = current_setting('app.tenant_id', true) GROUP BY c.name ORDER BY total_spent DESC LIMIT 10;";
            }
            const res = await client.query(sql);
            return res.rows;
          });

          return {
            content: [{ type: "text" as const, text: `Sales summary by ${group_by}:\n${JSON.stringify(rows, null, 2)}` }],
            structuredContent: { group_by, summary: rows },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error generating summary: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "create_order",
      {
        description: "Create a new order transactionally for the authenticated company.",
        inputSchema: withJsonSchema(
          z.object({
            customer_id: z.string().min(1).describe("Customer ID"),
            items: z
              .array(
                z.object({
                  product_id: z.string().min(1),
                  quantity: z.number().int().min(1),
                  unit_price: z.number().positive(),
                })
              )
              .min(1)
              .describe("Order items"),
          })
        ),
        annotations: { destructiveHint: false },
      },
      async ({ customer_id, items }) => {
        try {
          const orderId = await forTenant(async (client) => {
            const newOrderId = `ord_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
            await client.query(
              "INSERT INTO orders (order_id, org_id, customer_id, order_date) VALUES ($1, current_setting('app.tenant_id', true), $2, NOW());",
              [newOrderId, customer_id]
            );

            for (const item of items) {
              const itemId = `item_${crypto.randomUUID().slice(0, 10)}`;
              await client.query(
                "INSERT INTO order_items (item_id, org_id, order_id, product_id, quantity, unit_price) VALUES ($1, current_setting('app.tenant_id', true), $2, $3, $4, $5);",
                [itemId, newOrderId, item.product_id, item.quantity, item.unit_price]
              );
            }
            return newOrderId;
          });

          return {
            content: [{ type: "text" as const, text: `Successfully created transactional order '${orderId}'.` }],
            structuredContent: { order_id: orderId, status: "created" },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error creating order: ${msg}` }], isError: true };
        }
      }
    );

    return server;
  },
  { allowedOriginHostnames: "*" }
);

export default {
  async fetch(request: Request, env: Step06Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    const authResponse = await handleOAuthRoutes(request, env, origin, "Stockroom Production Data (Step 06)");
    if (authResponse) return authResponse;

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-06" });
    }

    if (url.pathname === "/mcp") {
      const caller = await verifyBearerAndMembership(request, env, origin);
      if (!caller) {
        return unauthorizedResponse(request, origin);
      }
      const mcpReq = normalizeMcpRequest(request);
      const res = await contextStorage.run({ env, user: caller }, async () => handler(mcpReq, env, ctx));
      return withCors(res, request);
    }

    return new Response("Not found", { status: 404 });
  },
};
