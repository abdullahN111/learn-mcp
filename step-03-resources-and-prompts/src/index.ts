import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer, ResourceTemplate, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import * as z from "zod/v4";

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

const envStorage = new AsyncLocalStorage<Env>();

function requireNotesKv(): KVNamespace {
  const kv = envStorage.getStore()?.NOTES;
  if (!kv) {
    throw new Error("NOTES KV binding is not configured.");
  }
  return kv;
}

const handler = createMcpHandler(
  () => {
    const server = new McpServer(
      { name: "learn-mcp-step-03", version: "1.1.0" },
      {
        instructions:
          "Manage notes via tools, read notes as resources (note://{id}), or use the summarize_notes prompt.",
      }
    );

    server.registerTool(
      "list_notes",
      {
        title: "List Notes",
        description: "List all available notes with their IDs and titles.",
        inputSchema: withJsonSchema(z.object({})),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      async () => {
        try {
          const kv = requireNotesKv();
          const listed = await kv.list();
          const notes: Array<{ id: string; title: string; updatedAt: string | null }> = [];
          for (const k of listed.keys) {
            const raw = await kv.get(k.name);
            if (raw) {
              try {
                const note = JSON.parse(raw) as { title?: string; updatedAt?: string };
                notes.push({ id: k.name, title: note.title ?? "Untitled", updatedAt: note.updatedAt ?? null });
              } catch {
                notes.push({ id: k.name, title: "Untitled", updatedAt: null });
              }
            }
          }
          return {
            content: [{ type: "text", text: `Found ${notes.length} note(s):\n${JSON.stringify(notes, null, 2)}` }],
            structuredContent: { notes },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text", text: `Error listing notes: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "get_note",
      {
        title: "Get Note",
        description: "Retrieve the full content of a specific note by its unique ID.",
        inputSchema: withJsonSchema(z.object({ id: z.string().trim().min(1).max(120).describe("Note unique ID") })),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      async ({ id }) => {
        try {
          const raw = await requireNotesKv().get(id);
          if (!raw) {
            return { content: [{ type: "text", text: `Note with id '${id}' not found.` }], isError: true };
          }
          const note = JSON.parse(raw) as { title: string; content: string; createdAt?: string; updatedAt?: string };
          return {
            content: [{ type: "text", text: `Note '${note.title}' (${id}):\n\n${note.content}` }],
            structuredContent: { id, ...note },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text", text: `Error retrieving note '${id}': ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "create_note",
      {
        title: "Create Note",
        description: "Create a new note with a title and text content.",
        inputSchema: withJsonSchema(
          z.object({
            title: z.string().trim().min(1).max(100).describe("Note title"),
            content: z.string().trim().min(1).max(5000).describe("Note content"),
          })
        ),
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      async ({ title, content }) => {
        try {
          const id = `note_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          const now = new Date().toISOString();
          const note = { title, content, createdAt: now, updatedAt: now };
          await requireNotesKv().put(id, JSON.stringify(note));
          return {
            content: [{ type: "text", text: `Successfully created note '${title}' with ID '${id}'.` }],
            structuredContent: { id, ...note },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text", text: `Error creating note: ${msg}` }], isError: true };
        }
      }
    );

    server.registerTool(
      "delete_note",
      {
        title: "Delete Note",
        description: "Permanently delete a note by its unique ID.",
        inputSchema: withJsonSchema(z.object({ id: z.string().trim().min(1).max(120).describe("Note unique ID to delete") })),
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async ({ id }) => {
        try {
          const kv = requireNotesKv();
          const raw = await kv.get(id);
          if (!raw) {
            return { content: [{ type: "text", text: `Cannot delete: Note with id '${id}' does not exist.` }], isError: true };
          }
          await kv.delete(id);
          return {
            content: [{ type: "text", text: `Successfully deleted note with ID '${id}'.` }],
            structuredContent: { deletedId: id },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text", text: `Error deleting note '${id}': ${msg}` }], isError: true };
        }
      }
    );

    // Resources
    server.registerResource(
      "note",
      new ResourceTemplate("note://{id}", {
        list: async () => {
          const listed = await requireNotesKv().list();
          return {
            resources: listed.keys.map((k) => ({
              uri: `note://${k.name}`,
              name: `Note ${k.name}`,
              mimeType: "text/plain",
              description: "A note stored in Step 3 isolated KV",
            })),
          };
        },
      }),
      {
        title: "Note Resource",
        description: "Read individual notes by URI note://{id}",
        mimeType: "text/plain",
      },
      async (uri, variables) => {
        const id = String(variables.id ?? "");
        const raw = await requireNotesKv().get(id);
        if (!raw) throw new Error(`Note not found: ${id}`);
        const note = JSON.parse(raw) as { title: string; content: string };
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
        description: "Generate a prompt to summarize notes, optionally filtered by a keyword or tag.",
        argsSchema: withJsonSchema(
          z.object({
            tag: z.string().trim().max(60).optional().describe("Optional focus keyword for the summary"),
          })
        ),
      },
      async ({ tag }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Please review my saved notes${tag ? ` focusing on '${tag}'` : ""}. Use the list_notes tool or read note resources to gather them, then provide a clear, structured summary.`,
            },
          },
        ],
      })
    );

    return server;
  },
  { allowedOriginHostnames: "*" }
);

function normalizeMcpRequest(request: Request): Request {
  const accept = request.headers.get("Accept") || "";
  if (request.method === "POST" && (!accept.includes("application/json") || !accept.includes("text/event-stream"))) {
    const headers = new Headers(request.headers);
    headers.set("Accept", "application/json, text/event-stream");
    return new Request(request, { headers });
  }
  return request;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const reqOrigin = request.headers.get("Origin");

    if (url.pathname === "/mcp") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": reqOrigin || "*",
            "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version",
            "Access-Control-Max-Age": "86400",
            Vary: "Origin",
          },
        });
      }
      const res = await envStorage.run(env, () => handler(normalizeMcpRequest(request), env, ctx));
      if (!reqOrigin) return res;
      const headers = new Headers(res.headers);
      headers.set("Access-Control-Allow-Origin", reqOrigin);
      headers.set("Vary", "Origin");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", server: "learn-mcp-step-03" });
    }
    return new Response("Not found", { status: 404 });
  },
};
