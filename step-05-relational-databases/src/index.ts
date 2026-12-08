import "./zod-bootstrap.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { Pool } from "pg";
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

interface Step05Env extends AuthEnv {
  HYPERDRIVE?: Hyperdrive;
}

const contextStorage = new AsyncLocalStorage<{ env: Step05Env; user: VerifiedCaller }>();

function requireContext() {
  const store = contextStorage.getStore();
  if (!store) throw new Error("Unauthorized");
  return store;
}

async function queryNeonForTenant(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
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
    const res = await client.query(sql, params);
    await client.query("COMMIT");
    return res.rows as Record<string, unknown>[];
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

const handler = createMcpHandler(
  () => {
    const server = new McpServer(
      { name: "learn-mcp-step-05", version: "2.0.0" },
      {
        instructions:
          "Query normalized 3NF sales data from Neon Postgres via Hyperdrive using describe_schema, answer_business_question, and compare_designs.",
      }
    );

    server.registerTool(
      "describe_schema",
      {
        description: "Describe the normalized 3NF sales schema (customers, categories, products, orders, order_items).",
        inputSchema: withJsonSchema(z.object({})),
        annotations: { readOnlyHint: true },
      },
      async () => {
        const schemaInfo = {
          tables: [
            { name: "customers", columns: ["customer_id", "org_id", "name", "email", "city"], pk: "customer_id" },
            { name: "categories", columns: ["category_id", "org_id", "name"], pk: "category_id" },
            { name: "products", columns: ["product_id", "org_id", "name", "category_id", "unit_price"], pk: "product_id" },
            { name: "orders", columns: ["order_id", "org_id", "customer_id", "order_date"], pk: "order_id" },
            { name: "order_items", columns: ["item_id", "org_id", "order_id", "product_id", "quantity", "unit_price"], pk: "item_id" },
          ],
        };
        return {
          content: [{ type: "text" as const, text: `Sales Schema Description:\n${JSON.stringify(schemaInfo, null, 2)}` }],
          structuredContent: schemaInfo,
        };
      }
    );

    server.registerTool(
      "answer_business_question",
      {
        description: "Answer a named business sales question using fixed parameterized SQL against Neon Postgres.",
        inputSchema: withJsonSchema(
          z.object({
            question: z
              .enum(["monthly_revenue", "top_products", "best_customers", "category_sales"])
              .describe("The business question to answer"),
          })
        ),
        annotations: { readOnlyHint: true },
      },
      async ({ question }) => {
        try {
          const { user } = requireContext();
          let sql = "";
          switch (question) {
            case "monthly_revenue":
              sql =
                "SELECT DATE_TRUNC('month', order_date) AS month, SUM(quantity * unit_price) AS revenue FROM orders JOIN order_items USING (order_id, org_id) WHERE org_id = $1 GROUP BY month ORDER BY month DESC;";
              break;
            case "top_products":
              sql =
                "SELECT p.name, SUM(oi.quantity) AS total_sold FROM order_items oi JOIN products p USING (product_id, org_id) WHERE oi.org_id = $1 GROUP BY p.name ORDER BY total_sold DESC LIMIT 5;";
              break;
            case "best_customers":
              sql =
                "SELECT c.name, SUM(oi.quantity * oi.unit_price) AS total_spent FROM orders o JOIN customers c USING (customer_id, org_id) JOIN order_items oi USING (order_id, org_id) WHERE o.org_id = $1 GROUP BY c.name ORDER BY total_spent DESC LIMIT 5;";
              break;
            case "category_sales":
              sql =
                "SELECT cat.name AS category, SUM(oi.quantity * oi.unit_price) AS revenue FROM order_items oi JOIN products p USING (product_id, org_id) JOIN categories cat USING (category_id, org_id) WHERE oi.org_id = $1 GROUP BY category ORDER BY revenue DESC;";
              break;
          }
          const rows = await queryNeonForTenant(sql, [user.orgId]);
          return {
            content: [{ type: "text" as const, text: `Results for '${question}':\n${JSON.stringify(rows, null, 2)}` }],
            structuredContent: { orgId: user.orgId, question, rows },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error answering question: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "compare_designs",
      {
        description: "Compare query results between the flat spreadsheet design and the normalized 3NF design to demonstrate anomaly prevention.",
        inputSchema: withJsonSchema(
          z.object({
            question: z.enum(["monthly_revenue", "top_products"]).describe("Question to compare"),
          })
        ),
        annotations: { readOnlyHint: true },
      },
      async ({ question }) => {
        const comparison = {
          question,
          flat_spreadsheet: { anomaly: "Repeated customer data can lead to conflicting update anomalies and duplicated totals." },
          normalized_3nf: { consistency: "Guaranteed single source of truth; foreign keys prevent orphan records and update anomalies." },
        };
        return {
          content: [{ type: "text" as const, text: `Design Comparison for '${question}':\n${JSON.stringify(comparison, null, 2)}` }],
          structuredContent: comparison,
        };
      }
    );

    return server;
  },
  { allowedOriginHostnames: "*" }
);

export default {
  async fetch(request: Request, env: Step05Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    const authResponse = await handleOAuthRoutes(request, env, origin, "Stockroom Sales Schema (Step 05)");
    if (authResponse) return authResponse;

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-05" });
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
