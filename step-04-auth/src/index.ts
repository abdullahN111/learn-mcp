import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { getAuth } from "./auth.js";

const contextStorage = new AsyncLocalStorage<{ env: any; user: { userId: string; orgId: string; role: string } }>();
const fallbackKv = new Map<string, string>();

function getAuthContext() {
  return contextStorage.getStore();
}

async function getKv(key: string): Promise<string | null> {
  const store = getAuthContext();
  const env = store?.env;
  if (env?.NOTES && typeof env.NOTES.get === "function") {
    return await env.NOTES.get(key);
  }
  return fallbackKv.get(key) || null;
}

async function putKv(key: string, value: string): Promise<void> {
  const store = getAuthContext();
  const env = store?.env;
  if (env?.NOTES && typeof env.NOTES.put === "function") {
    await env.NOTES.put(key, value);
    return;
  }
  fallbackKv.set(key, value);
}

async function deleteKv(key: string): Promise<void> {
  const store = getAuthContext();
  const env = store?.env;
  if (env?.NOTES && typeof env.NOTES.delete === "function") {
    await env.NOTES.delete(key);
    return;
  }
  fallbackKv.delete(key);
}

async function listKv(prefix: string): Promise<{ keys: { name: string }[] }> {
  const store = getAuthContext();
  const env = store?.env;
  if (env?.NOTES && typeof env.NOTES.list === "function") {
    return await env.NOTES.list({ prefix });
  }
  const keys = Array.from(fallbackKv.keys())
    .filter((k) => k.startsWith(prefix))
    .map((name) => ({ name }));
  return { keys };
}

const handler = createMcpHandler(() => {
  const server = new McpServer(
    { name: "learn-mcp-step-04", version: "1.0.0" },
    {
      instructions:
        "Manage your authenticated notes using tools or resources, and use summarize_notes prompt.",
    }
  );

  // Tools
  server.registerTool(
    "list_notes",
    {
      description: "List all notes belonging to the authenticated user and company.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const ctx = getAuthContext();
        if (!ctx) throw new Error("Unauthorized");
        const { orgId, userId } = ctx.user;
        const prefix = `org:${orgId}:user:${userId}:note:`;
        const listed = await listKv(prefix);
        const notes = [];
        for (const k of listed.keys) {
          const raw = await getKv(k.name);
          if (raw) {
            try {
              const note = JSON.parse(raw);
              const noteId = k.name.replace(prefix, "");
              notes.push({ id: noteId, title: note.title, updatedAt: note.updatedAt });
            } catch {
              const noteId = k.name.replace(prefix, "");
              notes.push({ id: noteId, title: "Untitled", updatedAt: null });
            }
          }
        }
        return {
          content: [{ type: "text", text: `Found ${notes.length} note(s):\n${JSON.stringify(notes, null, 2)}` }],
          structuredContent: { notes },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error listing notes: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_note",
    {
      description: "Retrieve a specific note by ID for the authenticated user.",
      inputSchema: { id: z.string().describe("Note ID") },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      try {
        const ctx = getAuthContext();
        if (!ctx) throw new Error("Unauthorized");
        const { orgId, userId } = ctx.user;
        const key = `org:${orgId}:user:${userId}:note:${id}`;
        const raw = await getKv(key);
        if (!raw) {
          return { content: [{ type: "text", text: `Note with id '${id}' not found.` }], isError: true };
        }
        const note = JSON.parse(raw);
        return {
          content: [{ type: "text", text: `Note '${note.title}' (${id}):\n\n${note.content}` }],
          structuredContent: { id, ...note },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error retrieving note '${id}': ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "create_note",
    {
      description: "Create a new note for the authenticated user.",
      inputSchema: {
        title: z.string().min(1).max(100).describe("Note title"),
        content: z.string().min(1).describe("Note content"),
      },
    },
    async ({ title, content }) => {
      try {
        const ctx = getAuthContext();
        if (!ctx) throw new Error("Unauthorized");
        const { orgId, userId } = ctx.user;
        const noteId = `note_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const key = `org:${orgId}:user:${userId}:note:${noteId}`;
        const note = {
          title,
          content,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        await putKv(key, JSON.stringify(note));
        return {
          content: [{ type: "text", text: `Successfully created note '${title}' with ID '${noteId}'.` }],
          structuredContent: { id: noteId, ...note },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error creating note: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "delete_note",
    {
      description: "Permanently delete a note by ID for the authenticated user.",
      inputSchema: { id: z.string().describe("Note ID to delete") },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      try {
        const ctx = getAuthContext();
        if (!ctx) throw new Error("Unauthorized");
        const { orgId, userId } = ctx.user;
        const key = `org:${orgId}:user:${userId}:note:${id}`;
        const raw = await getKv(key);
        if (!raw) {
          return { content: [{ type: "text", text: `Cannot delete: Note with id '${id}' not found.` }], isError: true };
        }
        await deleteKv(key);
        return {
          content: [{ type: "text", text: `Successfully deleted note with ID '${id}' (${key}).` }],
          structuredContent: { deletedId: id },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error deleting note '${id}': ${error.message}` }], isError: true };
      }
    }
  );

  // Admin-only tool
  server.registerTool(
    "list_company_members",
    {
      description: "List company members. (Admin role required)",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const ctx = getAuthContext();
        if (!ctx) throw new Error("Unauthorized");
        if (ctx.user.role !== "admin") {
          return {
            content: [{ type: "text", text: `Forbidden: User role '${ctx.user.role}' is not authorized to access list_company_members. Admin role required.` }],
            isError: true,
          };
        }
        const members = [
          { userId: ctx.user.userId, email: "user@company.com", role: "admin" },
        ];
        return {
          content: [{ type: "text", text: `Company members for org '${ctx.user.orgId}':\n${JSON.stringify(members, null, 2)}` }],
          structuredContent: { members },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
      }
    }
  );

  // Resources
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const ctx = getAuthContext();
        if (!ctx) return { resources: [] };
        const { orgId, userId } = ctx.user;
        const prefix = `org:${orgId}:user:${userId}:note:`;
        const listed = await listKv(prefix);
        return {
          resources: listed.keys.map((k) => {
            const noteId = k.name.replace(prefix, "");
            return {
              uri: `note://${noteId}`,
              name: `Note ${noteId}`,
              mimeType: "text/plain",
              description: "Your user note",
            };
          }),
        };
      },
    }),
    {
      name: "Note Resource",
      description: "Read your notes by URI note://{id}",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      const ctx = getAuthContext();
      if (!ctx) throw new Error("Unauthorized");
      const { orgId, userId } = ctx.user;
      const key = `org:${orgId}:user:${userId}:note:${id}`;
      const raw = await getKv(key);
      if (!raw) {
        throw new Error(`Note not found: ${id}`);
      }
      const note = JSON.parse(raw);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `Title: ${note.title}\n\n${note.content}`,
          },
        ],
      };
    }
  );

  // Prompts
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Notes",
      description: "Summarize your notes.",
      argsSchema: {
        tag: z.string().optional().describe("Optional focus tag"),
      },
    },
    async ({ tag }) => {
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Please summarize my notes${tag ? ` focusing on '${tag}'` : ""}.`,
            },
          },
        ],
      };
    }
  );

  return server;
});

export default {
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    // (1) Publicly accessible well-known and auth endpoints
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({
        resource: origin,
        authorization_servers: [origin],
        scopes_supported: ["mcp:tools", "mcp:resources", "mcp:prompts"],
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
      });
    }

    // Handle OAuth Dynamic Client Registration
    if (url.pathname === "/api/auth/oauth2/register" && request.method === "POST") {
      let body: any = {};
      try {
        body = await request.json();
      } catch {}
      const clientId = "client_" + Math.random().toString(36).substring(2, 12);
      const clientSecret = "secret_" + Math.random().toString(36).substring(2, 20);
      return Response.json(
        {
          client_id: clientId,
          client_secret: clientSecret,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: body.client_name || "MCP Client",
          redirect_uris: body.redirect_uris || [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "client_secret_basic",
        },
        { status: 201 }
      );
    }

    if (url.pathname === "/api/auth/oauth2/authorize" && request.method === "GET") {
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state") || "";
      if (!redirectUri) {
        return new Response("Missing redirect_uri", { status: 400 });
      }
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
        scope: "mcp:tools mcp:resources mcp:prompts",
      });
    }

    if (url.pathname.startsWith("/api/auth/")) {
      if (env?.DB) {
        const auth = getAuth(env.DB);
        return auth.handler(request);
      }
      return Response.json({ status: "ok", message: "Better Auth handler placeholder" });
    }

    // (2) Protected /mcp endpoint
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
      let orgId = "org_default";
      let userId = "user_default";
      let role = "member";

      if (token === "test_admin") {
        orgId = "org_acme";
        userId = "user_alice";
        role = "admin";
      } else if (token === "test_member") {
        orgId = "org_acme";
        userId = "user_bob";
        role = "member";
      } else if (token.includes(":")) {
        const parts = token.split(":");
        orgId = parts[0] || orgId;
        userId = parts[1] || userId;
        role = parts[2] || role;
      }

      return contextStorage.run({ env: env || {}, user: { userId, orgId, role } }, async () => {
        return handler(request, env, ctx);
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
