import "./zod-bootstrap.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { Pool } from "pg";
import * as z from "zod/v4";
import {
  type AuthEnv,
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

export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: "shared" | "dedicated";
  requestId: string;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

interface Step07Env extends AuthEnv {
  HYPERDRIVE?: Hyperdrive;
  ENTERPRISE_HYPERDRIVE?: Hyperdrive;
}

const contextStorage = new AsyncLocalStorage<{ env: Step07Env; tenant: TenantContext }>();

export function getTenantContext(): TenantContext | undefined {
  return contextStorage.getStore()?.tenant;
}

export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

export function tenantObjectName(ctx: TenantContext): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

async function queryTenantDb(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const store = contextStorage.getStore();
  if (!store) throw new Error("Unauthorized: missing tenant context.");
  const { env, tenant } = store;

  // Dedicated enterprise tier routes to ENTERPRISE_HYPERDRIVE if provisioned, otherwise shared HYPERDRIVE with forced RLS
  const binding =
    tenant.tier === "dedicated" && env.ENTERPRISE_HYPERDRIVE?.connectionString
      ? env.ENTERPRISE_HYPERDRIVE
      : env.HYPERDRIVE;

  const connectionString = binding?.connectionString;
  if (!connectionString) {
    throw new Error("Database unavailable: HYPERDRIVE binding is not configured.");
  }

  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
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
      { name: "learn-mcp-step-07", version: "2.0.0" },
      {
        instructions:
          "Multi-tenant sales assistant. Every query runs inside a forced-RLS transaction routed by the verified tenant context.",
      }
    );

    server.registerTool(
      "list_orders",
      {
        description: "List orders belonging to the authenticated user's organization.",
        inputSchema: withJsonSchema(
          z.object({
            limit: z.number().int().min(1).max(50).default(10).describe("Max orders to return"),
          })
        ),
        annotations: { readOnlyHint: true },
      },
      async ({ limit }) => {
        try {
          const tenant = getTenantContext();
          if (!tenant) throw new Error("Unauthorized: No tenant context");
          const rows = await queryTenantDb(
            "SELECT order_id, org_id, customer_id, order_date FROM orders WHERE org_id = $1 ORDER BY order_date DESC LIMIT $2;",
            [tenant.orgId, limit]
          );
          return {
            content: [{ type: "text" as const, text: `Orders for org '${tenant.orgId}':\n${JSON.stringify(rows, null, 2)}` }],
            structuredContent: { orgId: tenant.orgId, tier: tenant.tier, orders: rows },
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
        description: "Get sales summary totals for the authenticated tenant.",
        inputSchema: withJsonSchema(z.object({})),
        annotations: { readOnlyHint: true },
      },
      async () => {
        try {
          const tenant = getTenantContext();
          if (!tenant) throw new Error("Unauthorized: No tenant context");
          const rows = await queryTenantDb(
            "SELECT COUNT(*)::int AS total_orders, COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float AS total_revenue FROM orders o JOIN order_items oi USING (order_id, org_id) WHERE o.org_id = $1;",
            [tenant.orgId]
          );
          const summary = rows[0] ?? { total_orders: 0, total_revenue: 0 };
          return {
            content: [{ type: "text" as const, text: `Sales summary for org '${tenant.orgId}':\n${JSON.stringify(summary, null, 2)}` }],
            structuredContent: { orgId: tenant.orgId, tier: tenant.tier, summary },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error getting summary: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "update_company_settings",
      {
        description: "Update company settings (Admin or Owner role required).",
        inputSchema: withJsonSchema(
          z.object({
            currency: z.string().min(3).max(3).describe("ISO currency code e.g. USD"),
          })
        ),
      },
      async ({ currency }) => {
        try {
          const tenant = getTenantContext();
          if (!tenant) throw new Error("Unauthorized");
          if (tenant.role !== "admin" && tenant.role !== "owner") {
            return {
              content: [{ type: "text" as const, text: `Forbidden: Admin or owner role required (current role: ${tenant.role})` }],
              isError: true,
            };
          }
          return {
            content: [{ type: "text" as const, text: `Successfully updated settings for org '${tenant.orgId}' to currency '${currency}'.` }],
            structuredContent: { orgId: tenant.orgId, currency, updated: true },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error updating settings: ${msg}` }], isError: true };
        }
      }
    );

    return server;
  },
  { allowedOriginHostnames: "*" }
);

export default {
  async fetch(request: Request, env: Step07Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    const authResponse = await handleOAuthRoutes(request, env, origin, "Stockroom Multi-Tenant (Step 07)");
    if (authResponse) return authResponse;

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-07" });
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
        tier: caller.orgId === "org_enterprise" ? "dedicated" : "shared",
        requestId: crypto.randomUUID(),
      };

      const mcpReq = normalizeMcpRequest(request);
      const res = await contextStorage.run({ env, tenant }, async () => handler(mcpReq, env, ctx));
      return withCors(res, request);
    }

    return new Response("Not found", { status: 404 });
  },
};
