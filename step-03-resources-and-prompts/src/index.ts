import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

const envStorage = new AsyncLocalStorage<any>();
const fallbackKv = new Map<string, string>();

async function getKv(key: string): Promise<string | null> {
  const env = envStorage.getStore();
  if (env?.NOTES && typeof env.NOTES.get === "function") {
    return await env.NOTES.get(key);
  }
  return fallbackKv.get(key) || null;
}

async function putKv(key: string, value: string): Promise<void> {
  const env = envStorage.getStore();
  if (env?.NOTES && typeof env.NOTES.put === "function") {
    await env.NOTES.put(key, value);
    return;
  }
  fallbackKv.set(key, value);
}

async function deleteKv(key: string): Promise<void> {
  const env = envStorage.getStore();
  if (env?.NOTES && typeof env.NOTES.delete === "function") {
    await env.NOTES.delete(key);
    return;
  }
  fallbackKv.delete(key);
}

async function listKv(): Promise<{ keys: { name: string }[] }> {
  const env = envStorage.getStore();
  if (env?.NOTES && typeof env.NOTES.list === "function") {
    return await env.NOTES.list();
  }
  const keys = Array.from(fallbackKv.keys()).map((name) => ({ name }));
  return { keys };
}

const handler = createMcpHandler(() => {
  const server = new McpServer(
    { name: "learn-mcp-step-03", version: "1.0.0" },
    {
      instructions:
        "Manage notes via tools, read notes as resources (note://{id}), or use the summarize_notes prompt.",
    }
  );

  // Tools
  server.registerTool(
    "list_notes",
    {
      description: "List all available notes with their IDs and titles.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const listed = await listKv();
        const notes = [];
        for (const k of listed.keys) {
          const raw = await getKv(k.name);
          if (raw) {
            try {
              const note = JSON.parse(raw);
              notes.push({ id: k.name, title: note.title, updatedAt: note.updatedAt });
            } catch {
              notes.push({ id: k.name, title: "Untitled", updatedAt: null });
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
      description: "Retrieve the full content of a specific note by its unique ID.",
      inputSchema: { id: z.string().describe("Note unique ID") },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      try {
        const raw = await getKv(id);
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
      description: "Create a new note with a title and text content.",
      inputSchema: {
        title: z.string().min(1).max(100).describe("Note title"),
        content: z.string().min(1).describe("Note content"),
      },
    },
    async ({ title, content }) => {
      try {
        const id = `note_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const note = {
          title,
          content,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        await putKv(id, JSON.stringify(note));
        try {
          server.server.sendResourceListChanged();
        } catch {}
        return {
          content: [{ type: "text", text: `Successfully created note '${title}' with ID '${id}'.` }],
          structuredContent: { id, ...note },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error creating note: ${error.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "delete_note",
    {
      description: "Permanently delete a note by its unique ID.",
      inputSchema: { id: z.string().describe("Note unique ID to delete") },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      try {
        const raw = await getKv(id);
        if (!raw) {
          return { content: [{ type: "text", text: `Cannot delete: Note with id '${id}' does not exist.` }], isError: true };
        }
        await deleteKv(id);
        try {
          server.server.sendResourceListChanged();
        } catch {}
        return {
          content: [{ type: "text", text: `Successfully deleted note with ID '${id}'.` }],
          structuredContent: { deletedId: id },
        };
      } catch (error: any) {
        return { content: [{ type: "text", text: `Error deleting note '${id}': ${error.message}` }], isError: true };
      }
    }
  );

  // Resources
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const listed = await listKv();
        return {
          resources: listed.keys.map((k) => ({
            uri: `note://${k.name}`,
            name: `Note ${k.name}`,
            mimeType: "text/plain",
            description: "A user note stored in KV",
          })),
        };
      },
    }),
    {
      name: "Note Resource",
      description: "Read individual notes by URI note://{id}",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      const raw = await getKv(id);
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
      description: "Generate a prompt to summarize notes, optionally filtered by a keyword or tag.",
      argsSchema: {
        tag: z.string().optional().describe("Optional focus keyword for the summary"),
      },
    },
    async ({ tag }) => {
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Please review my saved notes${tag ? ` focusing on '${tag}'` : ""}. Use the list_notes tool or read note resources to gather them, then provide a clear, structured summary.`,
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
    return envStorage.run(env || {}, async () => {
      const url = new URL(request.url);
      if (url.pathname === "/mcp") {
        return handler(request, env, ctx);
      }
      return new Response("Not found", { status: 404 });
    });
  },
};
