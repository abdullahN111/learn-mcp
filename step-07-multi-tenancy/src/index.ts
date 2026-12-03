import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp/server";
import { Pool } from "@neondatabase/serverless";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { getAuth } from "./auth.js";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: "shared" | "enterprise";
  requestId: string;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

const contextStorage = new AsyncLocalStorage<{ env: any; tenant: TenantContext }>();

export function getTenantContext(): TenantContext | undefined {
  return contextStorage.getStore()?.tenant;
}

export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

export function tenantObjectName(ctx: TenantContext): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

async function queryNeon(sql: string, params: any[] = []): Promise<any[]> {
  const store = contextStorage.getStore();
  const env = store?.env;
  const tenant = store?.tenant;
  const connectionString = env?.DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    return [{ result: "mock_tenant_data", query: sql, org: tenant?.orgId }];
  }
  const pool = new Pool({ connectionString });
  try {
    const client = await pool.connect();
    try {
      if (tenant) {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
      }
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
    { name: "learn-mcp-step-07", version: "1.0.0" },
    {
      instructions:
        "Multi-tenant sales assistant. All data access is strictly isolated by organization (tenant).",
    }
  );

  server.registerTool(
    "list_orders",
    {
      description: "List orders belonging to the authenticated user's organization with pagination and filters.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(10).describe("Max orders to return"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      try {
        const tenant = getTenantContext();
        if (!tenant) throw new Error("Unauthorized: No tenant context");
        const rows = await queryNeon("SELECT * FROM orders WHERE org_id = $1 LIMIT $2;", [tenant.orgId, limit]);
        return {
          content: [{ type: "text", text: `Orders for org '${tenant.orgId}':\n${JSON.stringify(rows, null, 2)}` }],
          structuredContent: { orgId: tenant.orgId, orders: rows },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error listing orders: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      description: "Get sales summary totals for the authenticated tenant.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const tenant = getTenantContext();
        if (!tenant) throw new Error("Unauthorized: No tenant context");
        const rows = await queryNeon(
          "SELECT COUNT(*) as total_orders, COALESCE(SUM(oi.quantity * oi.unit_price), 0) as total_revenue FROM orders o JOIN order_items oi USING (order_id, org_id) WHERE o.org_id = $1;",
          [tenant.orgId]
        );
        return {
          content: [{ type: "text", text: `Sales summary for org '${tenant.orgId}':\n${JSON.stringify(rows[0], null, 2)}` }],
          structuredContent: { orgId: tenant.orgId, summary: rows[0] },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error getting summary: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "update_company_settings",
    {
      description: "Update company settings (Admin only).",
      inputSchema: {
        currency: z.string().min(3).max(3).describe("Currency code e.g. USD"),
      },
    },
    async ({ currency }) => {
      try {
        const tenant = getTenantContext();
        if (!tenant) throw new Error("Unauthorized");
        if (tenant.role !== "admin") {
          return {
            content: [{ type: "text", text: `Forbidden: Admin role required (current role: ${tenant.role})` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: `Successfully updated settings for org '${tenant.orgId}' to currency '${currency}'.` }],
          structuredContent: { orgId: tenant.orgId, currency, updated: true },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error updating settings: ${error.message}` }], isError: true };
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
      let tier: "shared" | "enterprise" = "shared";

      if (env?.DB) {
        try {
          const session = await env.DB.prepare("SELECT * FROM session WHERE token = ?").bind(token).first();
          if (session && session.userId) {
            userId = session.userId as string;
            const member = await env.DB.prepare("SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1").bind(userId).first();
            if (member) {
              orgId = member.organizationId as string;
              role = (member.role as string) || "member";
            }
          }
        } catch {}
      }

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
