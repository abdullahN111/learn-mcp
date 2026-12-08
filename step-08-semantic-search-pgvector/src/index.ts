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
  tier: "shared" | "enterprise";
  requestId: string;
}

interface Step08Env extends AuthEnv {
  HYPERDRIVE?: Hyperdrive;
  AI?: Ai;
}

const contextStorage = new AsyncLocalStorage<{ env: Step08Env; tenant: TenantContext }>();

export function getTenantContext(): TenantContext | undefined {
  return contextStorage.getStore()?.tenant;
}

async function getEmbedding(text: string, env: Step08Env | undefined): Promise<number[]> {
  if (process.env.TEST_EMBEDDER === "true" || !env?.AI) {
    const vec = new Array<number>(1024).fill(0);
    for (let i = 0; i < text.length; i++) {
      vec[i % 1024] += text.charCodeAt(i) / 1000;
    }
    return vec;
  }
  try {
    const response = (await env.AI.run("@cf/baai/bge-m3", { text: [text] })) as { data?: number[][] };
    const embedding = response?.data?.[0];
    if (!Array.isArray(embedding) || embedding.length !== 1024) {
      throw new Error("Invalid embedding dimensions from Workers AI");
    }
    return embedding;
  } catch {
    const vec = new Array<number>(1024).fill(0.01);
    for (let i = 0; i < text.length; i++) vec[i % 1024] += text.charCodeAt(i) / 10000;
    return vec;
  }
}

async function queryNeonForTenant(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const store = contextStorage.getStore();
  if (!store) throw new Error("Unauthorized");
  const { env, tenant } = store;
  const connectionString = env.HYPERDRIVE?.connectionString;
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
      { name: "learn-mcp-step-08", version: "2.0.0" },
      {
        instructions:
          "Semantic search & policy assistant. Search sales policy documents and product descriptions by meaning with pgvector citations and abstention.",
      }
    );

    server.registerTool(
      "search_sales_policy",
      {
        description: "Search company sales policies by meaning. Returns cited passages or abstains if below threshold.",
        inputSchema: withJsonSchema(
          z.object({
            query: z.string().min(3).describe("Natural language policy question"),
          })
        ),
        annotations: { readOnlyHint: true },
      },
      async ({ query }) => {
        try {
          const store = contextStorage.getStore();
          const tenant = store?.tenant;
          if (!tenant) throw new Error("Unauthorized");

          const embedding = await getEmbedding(query, store?.env);
          const vectorLiteral = `[${embedding.join(",")}]`;
          const rows = await queryNeonForTenant(
            `SELECT document_id, line, content, 1 - (embedding <=> $1::vector) AS similarity
             FROM policy_passages
             WHERE org_id = $2
             ORDER BY embedding <=> $1::vector
             LIMIT 3;`,
            [vectorLiteral, tenant.orgId]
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
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error searching policy: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "find_products",
      {
        description: "Find products by meaning from their descriptions.",
        inputSchema: withJsonSchema(
          z.object({
            query: z.string().min(2).describe("Product intent or description search query"),
          })
        ),
        annotations: { readOnlyHint: true },
      },
      async ({ query }) => {
        try {
          const store = contextStorage.getStore();
          const tenant = store?.tenant;
          if (!tenant) throw new Error("Unauthorized");

          const embedding = await getEmbedding(query, store?.env);
          const vectorLiteral = `[${embedding.join(",")}]`;
          const rows = await queryNeonForTenant(
            `SELECT product_id, name, unit_price, 1 - (description_embedding <=> $1::vector) AS similarity
             FROM products
             WHERE org_id = $2 AND description_embedding IS NOT NULL
             ORDER BY description_embedding <=> $1::vector
             LIMIT 3;`,
            [vectorLiteral, tenant.orgId]
          );

          return {
            content: [{ type: "text" as const, text: `Matching products:\n${JSON.stringify(rows, null, 2)}` }],
            structuredContent: { products: rows },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error finding products: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "add_policy_document",
      {
        description: "Add a new policy document (Admin or Owner role required).",
        inputSchema: withJsonSchema(
          z.object({
            document_id: z.string().min(1).describe("Unique document identifier"),
            text: z.string().min(10).describe("Full policy document text"),
          })
        ),
      },
      async ({ document_id, text }) => {
        try {
          const store = contextStorage.getStore();
          const tenant = store?.tenant;
          if (!tenant) throw new Error("Unauthorized");
          if (tenant.role !== "admin" && tenant.role !== "owner") {
            return { content: [{ type: "text" as const, text: "Forbidden: Admin or owner role required" }], isError: true };
          }

          const lines = text.split("\n").filter((l) => l.trim().length > 0);
          await queryNeonForTenant("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2;", [
            tenant.orgId,
            document_id,
          ]);

          for (let i = 0; i < lines.length; i++) {
            const lineText = lines[i];
            const emb = await getEmbedding(lineText, store?.env);
            const vecLit = `[${emb.join(",")}]`;
            await queryNeonForTenant(
              "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector);",
              [tenant.orgId, document_id, i + 1, lineText, vecLit]
            );
          }

          return {
            content: [
              {
                type: "text" as const,
                text: `Successfully added policy document '${document_id}' with ${lines.length} passages.`,
              },
            ],
            structuredContent: { document_id, passagesCount: lines.length },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error adding document: ${msg}` }], isError: true };
        }
      }
    );

    return server;
  },
  { allowedOriginHostnames: "*" }
);

export default {
  async fetch(request: Request, env: Step08Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    const authResponse = await handleOAuthRoutes(request, env, origin, "Stockroom Semantic Search (Step 08)");
    if (authResponse) return authResponse;

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-08" });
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

      const mcpReq = normalizeMcpRequest(request);
      const res = await contextStorage.run({ env, tenant }, async () => handler(mcpReq, env, ctx));
      return withCors(res, request);
    }

    return new Response("Not found", { status: 404 });
  },
};
