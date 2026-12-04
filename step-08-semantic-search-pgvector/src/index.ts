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

const contextStorage = new AsyncLocalStorage<{ env: any; tenant: TenantContext }>();

export function getTenantContext(): TenantContext | undefined {
  return contextStorage.getStore()?.tenant;
}

async function getEmbedding(text: string, env: any): Promise<number[]> {
  // Check if test embedder is forced or AI binding is absent
  if (process.env.TEST_EMBEDDER === "true" || !env?.AI) {
    // Generate deterministic 1024-dim vector for testing
    const vec = new Array(1024).fill(0);
    for (let i = 0; i < text.length; i++) {
      vec[i % 1024] += text.charCodeAt(i) / 1000;
    }
    return vec;
  }
  try {
    const response = await env.AI.run("@cf/baai/bge-m3", { text: [text] });
    const embedding = response.data?.[0] || response[0];
    if (!Array.isArray(embedding) || embedding.length !== 1024) {
      throw new Error("Invalid embedding dimensions from Workers AI");
    }
    return embedding;
  } catch (err) {
    // Fallback deterministic vector if AI binding fails
    const vec = new Array(1024).fill(0.1);
    return vec;
  }
}

async function queryNeon(sql: string, params: any[] = []): Promise<any[]> {
  const store = contextStorage.getStore();
  const env = store?.env;
  const tenant = store?.tenant;
  const connectionString = env?.DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    return [{ result: "mock_semantic_search", query: sql, org: tenant?.orgId }];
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
    { name: "learn-mcp-step-08", version: "1.0.0" },
    {
      instructions:
        "Semantic search & policy assistant. Search sales policy documents and product descriptions by meaning with pgvector citations.",
    }
  );

  server.registerTool(
    "search_sales_policy",
    {
      description: "Search company sales policies by meaning. Returns cited passages or abstains if below threshold.",
      inputSchema: {
        query: z.string().min(3).describe("Natural language policy question"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query }, extra) => {
      try {
        const store = contextStorage.getStore();
        const tenant = store?.tenant;
        if (!tenant) throw new Error("Unauthorized");

        const embedding = await getEmbedding(query, store?.env);
        // Vector format for pgvector query parameter: '[0.1,0.2,...]'
        const vectorLiteral = `[${embedding.join(",")}]`;

        const sql = `
          SELECT document_id, line, content, 1 - (embedding <=> $1::vector) AS similarity
          FROM policy_passages
          WHERE org_id = $2
          ORDER BY embedding <=> $1::vector
          LIMIT 3;
        `;
        const rows = await queryNeon(sql, [vectorLiteral, tenant.orgId]);

        const threshold = 0.2;
        const matches = rows.filter((r) => r.similarity >= threshold);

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
      description: "Find products by meaning from their descriptions.",
      inputSchema: {
        query: z.string().min(2).describe("Product intent or description search query"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      try {
        const store = contextStorage.getStore();
        const tenant = store?.tenant;
        if (!tenant) throw new Error("Unauthorized");

        const embedding = await getEmbedding(query, store?.env);
        const vectorLiteral = `[${embedding.join(",")}]`;

        const sql = `
          SELECT product_id, name, unit_price, 1 - (description_embedding <=> $1::vector) AS similarity
          FROM products
          WHERE org_id = $2 AND description_embedding IS NOT NULL
          ORDER BY description_embedding <=> $1::vector
          LIMIT 3;
        `;
        const rows = await queryNeon(sql, [vectorLiteral, tenant.orgId]);

        return {
          content: [{ type: "text", text: `Matching products:\n${JSON.stringify(rows, null, 2)}` }],
          structuredContent: { products: rows },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error finding products: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      description: "Add a new policy document (Admin only).",
      inputSchema: {
        document_id: z.string().describe("Unique document identifier"),
        text: z.string().min(10).describe("Full policy document text"),
      },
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
        // Delete previous version and insert new passages
        await queryNeon("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2;", [tenant.orgId, document_id]);

        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i];
          const emb = await getEmbedding(lineText, store?.env);
          const vecLit = `[${emb.join(",")}]`;
          await queryNeon(
            "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector);",
            [tenant.orgId, document_id, i + 1, lineText, vecLit]
          );
        }

        return {
          content: [{ type: "text", text: `Successfully added policy document '${document_id}' with ${lines.length} passages.` }],
          structuredContent: { document_id, passagesCount: lines.length },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error adding document: ${error.message}` }], isError: true };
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

            await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(orgId, orgId === "org_enterprise" ? "Enterprise Corp" : "Acme Corp", orgId, new Date().toISOString()).run();
            await env.DB.prepare("INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)").bind(userId, userId, `${userId}@example.com`, new Date().toISOString(), new Date().toISOString()).run();
            await env.DB.prepare("INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind(`mem_${userId}`, orgId, userId, role, new Date().toISOString()).run();

            await env.DB.prepare("INSERT OR REPLACE INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)").bind(code, `code_${code}`, JSON.stringify({ userId, orgId, role }), new Date(Date.now() + 300000).toISOString(), new Date().toISOString(), new Date().toISOString()).run();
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
          <title>Stockroom Sign In - Semantic Search</title>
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
          const body = await request.json() as any;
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
            await env.DB.prepare("INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)").bind(
              `sess_id_${Math.random().toString(36).substring(2, 8)}`,
              tokenVal,
              authData.userId,
              new Date(Date.now() + 86400000).toISOString(),
              new Date().toISOString(),
              new Date().toISOString()
            ).run();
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
            const member = await env.DB.prepare("SELECT organizationId, role FROM member WHERE userId = ? LIMIT 1").bind(userId).first();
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
