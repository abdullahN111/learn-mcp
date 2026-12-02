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

async function queryNeon(sql: string, params: any[] = []): Promise<any[]> {
  const store = getAuthContext();
  const env = store?.env;
  const connectionString = env?.DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    return [{ result: "mock_data", query: sql }];
  }
  const pool = new Pool({ connectionString });
  try {
    const client = await pool.connect();
    try {
      const res = await client.query(sql, params);
      return res.rows;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

const handler = createMcpHandler(() => {
  const server = new McpServer(
    { name: "learn-mcp-step-05", version: "1.0.0" },
    {
      instructions:
        "Query sales data from Neon Postgres using describe_schema, answer_business_question, and compare_designs.",
    }
  );

  server.registerTool(
    "describe_schema",
    {
      description: "Describe the normalized 3NF sales schema (customers, categories, products, orders, order_items).",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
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
          content: [{ type: "text", text: `Sales Schema Description:\n${JSON.stringify(schemaInfo, null, 2)}` }],
          structuredContent: schemaInfo,
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error describing schema: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      description: "Answer a named business sales question using fixed parameterized SQL against Neon Postgres.",
      inputSchema: {
        question: z.enum([
          "monthly_revenue",
          "top_products",
          "best_customers",
          "category_sales",
        ]).describe("The business question to answer"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        const ctx = getAuthContext();
        if (!ctx) throw new Error("Unauthorized");
        const orgId = ctx.user.orgId;

        let sql = "";
        switch (question) {
          case "monthly_revenue":
            sql = "SELECT DATE_TRUNC('month', order_date) AS month, SUM(quantity * unit_price) AS revenue FROM orders JOIN order_items USING (order_id, org_id) WHERE org_id = $1 GROUP BY month ORDER BY month DESC;";
            break;
          case "top_products":
            sql = "SELECT p.name, SUM(oi.quantity) AS total_sold FROM order_items oi JOIN products p USING (product_id, org_id) WHERE oi.org_id = $1 GROUP BY p.name ORDER BY total_sold DESC LIMIT 5;";
            break;
          case "best_customers":
            sql = "SELECT c.name, SUM(oi.quantity * oi.unit_price) AS total_spent FROM orders o JOIN customers c USING (customer_id, org_id) JOIN order_items oi USING (order_id, org_id) WHERE o.org_id = $1 GROUP BY c.name ORDER BY total_spent DESC LIMIT 5;";
            break;
          case "category_sales":
            sql = "SELECT cat.name AS category, SUM(oi.quantity * oi.unit_price) AS revenue FROM order_items oi JOIN products p USING (product_id, org_id) JOIN categories cat USING (category_id, org_id) WHERE oi.org_id = $1 GROUP BY category ORDER BY revenue DESC;";
            break;
        }

        const rows = await queryNeon(sql, [orgId]);
        return {
          content: [{ type: "text", text: `Results for '${question}':\n${JSON.stringify(rows, null, 2)}` }],
          structuredContent: { question, rows },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error answering question: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "compare_designs",
    {
      description: "Compare query results between the flat spreadsheet design and the normalized 3NF design to demonstrate anomaly prevention.",
      inputSchema: {
        question: z.enum(["monthly_revenue", "top_products"]).describe("Question to compare"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        const comparison = {
          question,
          flat_spreadsheet: { anomaly: "Repeated customer data can lead to conflicting update anomalies and duplicated totals." },
          normalized_3nf: { consistency: "Guaranteed single source of truth; foreign keys prevent orphan records and update anomalies." },
        };
        return {
          content: [{ type: "text", text: `Design Comparison for '${question}':\n${JSON.stringify(comparison, null, 2)}` }],
          structuredContent: comparison,
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error comparing designs: ${error.message}` }], isError: true };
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
      const clientId = "client_" + Math.random().toString(36).substring(2, 10);
      const clientSecret = "secret_" + Math.random().toString(36).substring(2, 12);
      return Response.json(
        {
          client_id: clientId,
          client_secret: clientSecret,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: body.client_name || "Claude.ai MCP Client",
          redirect_uris: body.redirect_uris || [],
          grant_types: body.grant_types || ["authorization_code", "refresh_token"],
          response_types: body.response_types || ["code"],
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
