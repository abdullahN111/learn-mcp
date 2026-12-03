import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp/server";
import { Pool } from "@neondatabase/serverless";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { getAuth } from "./auth.js";

const contextStorage = new AsyncLocalStorage<{ env: any; user: { userId: string; orgId: string; role: string } }>();

function getAuthContext() {
  return contextStorage.getStore();
}

async function forTenant<T>(fn: (client: any) => Promise<T>): Promise<T> {
  const store = getAuthContext();
  const env = store?.env;
  const orgId = store?.user?.orgId || "org_acme";
  const connectionString = env?.DATABASE_URL || process.env.DATABASE_URL;

  if (!connectionString) {
    // Mock client for testing when DATABASE_URL is absent
    const mockClient = {
      query: async (sql: string, params: any[]) => ({ rows: [{ result: "mock_success", sql, params }] })
    };
    return await fn(mockClient);
  }

  const pool = new Pool({ connectionString });
  const client = await pool.connect();
  try {
    await client.query("BEGIN;");
    await client.query("SELECT set_config('app.tenant_id', $1, true);", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT;");
    return result;
  } catch (error) {
    await client.query("ROLLBACK;");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

const handler = createMcpHandler(() => {
  const server = new McpServer(
    { name: "learn-mcp-step-06", version: "1.0.0" },
    {
      instructions:
        "Manage production orders and sales summaries with row-level security enforcement using list_orders, get_sales_summary, and create_order.",
    }
  );

  server.registerTool(
    "list_orders",
    {
      description: "List orders with optional filters and cursor pagination, enforced via RLS.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(10).describe("Max items to return"),
        starting_after: z.string().optional().describe("Cursor for pagination (order_id)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit, starting_after }) => {
      try {
        const rows = await forTenant(async (client) => {
          let sql = "SELECT order_id, customer_id, order_date FROM orders WHERE org_id = current_setting('app.tenant_id', true)";
          const params: any[] = [];
          if (starting_after) {
            sql += " AND order_id > $1";
            params.push(starting_after);
          }
          sql += " ORDER BY order_id ASC LIMIT $" + (params.length + 1) + ";";
          params.push(limit);
          const res = await client.query(sql, params);
          return res.rows;
        });

        return {
          content: [{ type: "text", text: `Orders page (${rows.length} results):\n${JSON.stringify(rows, null, 2)}` }],
          structuredContent: { orders: rows, next_cursor: rows.length > 0 ? rows[rows.length - 1].order_id : null },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error listing orders: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      description: "Get sales summary aggregated by month, product, or customer.",
      inputSchema: z.object({
        group_by: z.enum(["month", "product", "customer"]).describe("Aggregation dimension"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ group_by }) => {
      try {
        const rows = await forTenant(async (client) => {
          let sql = "";
          if (group_by === "month") {
            sql = "SELECT DATE_TRUNC('month', order_date) AS period, SUM(quantity * unit_price) AS total_sales FROM orders JOIN order_items USING (order_id, org_id) WHERE org_id = current_setting('app.tenant_id', true) GROUP BY period ORDER BY period DESC;";
          } else if (group_by === "product") {
            sql = "SELECT p.name AS product, SUM(oi.quantity) AS units_sold, SUM(oi.quantity * oi.unit_price) AS total_sales FROM order_items oi JOIN products p USING (product_id, org_id) WHERE oi.org_id = current_setting('app.tenant_id', true) GROUP BY p.name ORDER BY total_sales DESC LIMIT 10;";
          } else {
            sql = "SELECT c.name AS customer, SUM(oi.quantity * oi.unit_price) AS total_spent FROM orders o JOIN customers c USING (customer_id, org_id) JOIN order_items oi USING (order_id, org_id) WHERE o.org_id = current_setting('app.tenant_id', true) GROUP BY c.name ORDER BY total_spent DESC LIMIT 10;";
          }
          const res = await client.query(sql);
          return res.rows;
        });

        return {
          content: [{ type: "text", text: `Sales summary by ${group_by}:\n${JSON.stringify(rows, null, 2)}` }],
          structuredContent: { group_by, summary: rows },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error generating summary: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "create_order",
    {
      description: "Create a new order transactionally for the authenticated company.",
      inputSchema: z.object({
        customer_id: z.string().describe("Customer ID"),
        items: z.array(z.object({
          product_id: z.string(),
          quantity: z.number().int().min(1),
          unit_price: z.number().positive(),
        })).min(1).describe("Order items"),
      }),
      annotations: { destructiveHint: false },
    },
    async ({ customer_id, items }) => {
      try {
        const orderId = await forTenant(async (client) => {
          const newOrderId = `ord_${Date.now()}`;
          await client.query(
            "INSERT INTO orders (order_id, org_id, customer_id, order_date) VALUES ($1, current_setting('app.tenant_id', true), $2, NOW());",
            [newOrderId, customer_id]
          );

          for (const item of items) {
            const itemId = `item_${Math.random().toString(36).substring(2, 9)}`;
            await client.query(
              "INSERT INTO order_items (item_id, org_id, order_id, product_id, quantity, unit_price) VALUES ($1, current_setting('app.tenant_id', true), $2, $3, $4, $5);",
              [itemId, newOrderId, item.product_id, item.quantity, item.unit_price]
            );
          }
          return newOrderId;
        });

        return {
          content: [{ type: "text", text: `Successfully created transactional order '${orderId}'.` }],
          structuredContent: { order_id: orderId, status: "created" },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error creating order: ${error.message}` }], isError: true };
      }
    }
  );

  return server;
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

    if (url.pathname === "/api/auth/oauth2/authorize" && request.method === "GET") {
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state") || "";
      if (!redirectUri) return new Response("Missing redirect_uri", { status: 400 });
      const code = "auth_code_" + Math.random().toString(36).substring(2, 12);
      const redirectUrl = new URL(redirectUri);
      redirectUrl.searchParams.set("code", code);
      if (state) redirectUrl.searchParams.set("state", state);
      return Response.redirect(redirectUrl.toString(), 302);
    }

    if (url.pathname === "/api/auth/oauth2/token" && request.method === "POST") {
      return Response.json({
        access_token: "test_admin",
        token_type: "Bearer",
        expires_in: 3600,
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

      if (token === "test_member") {
        orgId = "org_acme";
        userId = "user_bob";
        role = "member";
      }

      return contextStorage.run({ env: env || {}, user: { userId, orgId, role } }, async () => {
        return handler(request, env, ctx);
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
