import "./zod-bootstrap.js";
import * as z from "zod/v4";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, ResourceTemplate, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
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

interface RequestContext {
  env: AuthEnv & { NOTES?: KVNamespace };
  user: VerifiedCaller;
}

const contextStorage = new AsyncLocalStorage<RequestContext>();

function requireContext(): RequestContext {
  const store = contextStorage.getStore();
  if (!store) throw new Error("Unauthorized");
  return store;
}

function requireNotesKv(env: RequestContext["env"]): KVNamespace {
  if (!env?.NOTES) {
    throw new Error("NOTES KV binding is not configured.");
  }
  return env.NOTES;
}

const handler = createMcpHandler(
  () => {
    const server = new McpServer(
      { name: "learn-mcp-step-04", version: "2.0.0" },
      {
        instructions:
          "Manage your authenticated company-scoped notes using tools or resources, and use the summarize_notes prompt.",
      }
    );

    server.registerTool(
      "list_notes",
      {
        description: "List all notes belonging to the authenticated user and company.",
        inputSchema: withJsonSchema(z.object({})),
        annotations: { readOnlyHint: true },
      },
      async () => {
        try {
          const { env, user } = requireContext();
          const kv = requireNotesKv(env);
          const prefix = `org:${user.orgId}:user:${user.userId}:note:`;
          const listed = await kv.list({ prefix });
          const notes = [];
          for (const k of listed.keys) {
            const raw = await kv.get(k.name);
            if (raw) {
              const noteId = k.name.slice(prefix.length);
              try {
                const note = JSON.parse(raw) as { title?: string; updatedAt?: string };
                notes.push({ id: noteId, title: note.title ?? "Untitled", updatedAt: note.updatedAt ?? null });
              } catch {
                notes.push({ id: noteId, title: "Untitled", updatedAt: null });
              }
            }
          }
          return {
            content: [{ type: "text" as const, text: `Found ${notes.length} note(s):\n${JSON.stringify(notes, null, 2)}` }],
            structuredContent: { notes },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error listing notes: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "get_note",
      {
        description: "Retrieve a specific note by ID for the authenticated user.",
        inputSchema: withJsonSchema(z.object({ id: z.string().min(1).describe("Note ID") })),
        annotations: { readOnlyHint: true },
      },
      async ({ id }) => {
        try {
          const { env, user } = requireContext();
          const kv = requireNotesKv(env);
          const key = `org:${user.orgId}:user:${user.userId}:note:${id}`;
          const raw = await kv.get(key);
          if (!raw) {
            return { content: [{ type: "text" as const, text: `Note with id '${id}' not found.` }], isError: true };
          }
          const note = JSON.parse(raw) as { title: string; content: string; createdAt: string; updatedAt: string };
          return {
            content: [{ type: "text" as const, text: `Note '${note.title}' (${id}):\n\n${note.content}` }],
            structuredContent: { id, ...note },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error retrieving note '${id}': ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "create_note",
      {
        description: "Create a new note for the authenticated user.",
        inputSchema: withJsonSchema(
          z.object({
            title: z.string().min(1).max(100).describe("Note title"),
            content: z.string().min(1).describe("Note content"),
          })
        ),
      },
      async ({ title, content }) => {
        try {
          const { env, user } = requireContext();
          const kv = requireNotesKv(env);
          const noteId = `note_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
          const key = `org:${user.orgId}:user:${user.userId}:note:${noteId}`;
          const now = new Date().toISOString();
          const note = { title, content, createdAt: now, updatedAt: now };
          await kv.put(key, JSON.stringify(note));
          return {
            content: [{ type: "text" as const, text: `Successfully created note '${title}' with ID '${noteId}'.` }],
            structuredContent: { id: noteId, ...note },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error creating note: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "delete_note",
      {
        description: "Permanently delete a note by ID for the authenticated user.",
        inputSchema: withJsonSchema(z.object({ id: z.string().min(1).describe("Note ID to delete") })),
        annotations: { destructiveHint: true },
      },
      async ({ id }) => {
        try {
          const { env, user } = requireContext();
          const kv = requireNotesKv(env);
          const key = `org:${user.orgId}:user:${user.userId}:note:${id}`;
          const raw = await kv.get(key);
          if (!raw) {
            return { content: [{ type: "text" as const, text: `Cannot delete: Note with id '${id}' not found.` }], isError: true };
          }
          await kv.delete(key);
          return {
            content: [{ type: "text" as const, text: `Successfully deleted note with ID '${id}'.` }],
            structuredContent: { deletedId: id },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error deleting note '${id}': ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "list_company_members",
      {
        description: "List members of the caller's authenticated company (owner or admin role required).",
        inputSchema: withJsonSchema(z.object({})),
        annotations: { readOnlyHint: true },
      },
      async () => {
        try {
          const { env, user } = requireContext();
          if (user.role !== "admin" && user.role !== "owner") {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Forbidden: role '${user.role}' cannot access list_company_members. Admin or owner role required.`,
                },
              ],
              isError: true,
            };
          }
          if (!env.DB) {
            return { content: [{ type: "text" as const, text: "Auth database not configured." }], isError: true };
          }
          const rows = await env.DB.prepare(
            `SELECT m.userId, u.name, u.email, m.role
             FROM member m
             JOIN user u ON u.id = m.userId
             WHERE m.organizationId = ?
             ORDER BY u.email ASC;`
          )
            .bind(user.orgId)
            .all<{ userId: string; name: string; email: string; role: string }>();
          const members = rows.results || [];
          return {
            content: [{ type: "text" as const, text: `Company members for '${user.orgId}':\n${JSON.stringify(members, null, 2)}` }],
            structuredContent: { orgId: user.orgId, members },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: `Error listing company members: ${msg}` }], isError: true };
        }
      }
    );

    server.registerResource(
      "note",
      new ResourceTemplate("note://{id}", {
        list: async () => {
          const { env, user } = requireContext();
          const kv = requireNotesKv(env);
          const prefix = `org:${user.orgId}:user:${user.userId}:note:`;
          const listed = await kv.list({ prefix });
          return {
            resources: listed.keys.map((k) => {
              const noteId = k.name.slice(prefix.length);
              return {
                uri: `note://${noteId}`,
                name: `Note ${noteId}`,
                mimeType: "text/plain",
                description: "Authenticated user note",
              };
            }),
          };
        },
      }),
      {
        title: "Note Resource",
        description: "Read your notes by URI note://{id}",
        mimeType: "text/plain",
      },
      async (uri, { id }) => {
        const { env, user } = requireContext();
        const kv = requireNotesKv(env);
        const key = `org:${user.orgId}:user:${user.userId}:note:${id}`;
        const raw = await kv.get(key);
        if (!raw) throw new Error(`Note not found: ${id}`);
        const note = JSON.parse(raw) as { title: string; content: string };
        return {
          contents: [{ uri: uri.href, mimeType: "text/plain", text: `Title: ${note.title}\n\n${note.content}` }],
        };
      }
    );

    server.registerPrompt(
      "summarize_notes",
      {
        title: "Summarize Notes",
        description: "Summarize your company-scoped notes.",
        argsSchema: withJsonSchema(z.object({ tag: z.string().optional().describe("Optional focus tag") })),
      },
      async ({ tag }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text" as const,
              text: `Please summarize my notes${tag ? ` focusing on '${tag}'` : ""}.`,
            },
          },
        ],
      })
    );

    return server;
  },
  { allowedOriginHostnames: "*" }
);

export default {
  async fetch(request: Request, env: AuthEnv & { NOTES?: KVNamespace }, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    const authResponse = await handleOAuthRoutes(request, env, origin, "Stockroom Notes (Step 04)");
    if (authResponse) return authResponse;

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-04" });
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
