import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

let currentEnv: any = null;

// In-memory fallback map for local testing when KV is not bound
const fallbackKv = new Map<string, string>();

async function getKv(env: any, key: string): Promise<string | null> {
  const envRef = env || currentEnv;
  if (envRef?.NOTES && typeof envRef.NOTES.get === "function") {
    return await envRef.NOTES.get(key);
  }
  return fallbackKv.get(key) || null;
}

async function putKv(env: any, key: string, value: string): Promise<void> {
  const envRef = env || currentEnv;
  if (envRef?.NOTES && typeof envRef.NOTES.put === "function") {
    await envRef.NOTES.put(key, value);
    return;
  }
  fallbackKv.set(key, value);
}

async function deleteKv(env: any, key: string): Promise<void> {
  const envRef = env || currentEnv;
  if (envRef?.NOTES && typeof envRef.NOTES.delete === "function") {
    await envRef.NOTES.delete(key);
    return;
  }
  fallbackKv.delete(key);
}

async function listKv(env: any): Promise<{ keys: { name: string }[] }> {
  const envRef = env || currentEnv;
  if (envRef?.NOTES && typeof envRef.NOTES.list === "function") {
    return await envRef.NOTES.list();
  }
  const keys = Array.from(fallbackKv.keys()).map((name) => ({ name }));
  return { keys };
}

const handler = createMcpHandler(() => {
  const env = currentEnv;
  const server = new McpServer(
    { name: "learn-mcp-step-02", version: "1.0.0" },
    {
      instructions:
        "Manage notes using list_notes, get_note, create_note, and delete_note. Use list_notes first to find note IDs.",
    }
  );

  server.registerTool(
    "list_notes",
    {
      description: "List all available notes with their IDs and titles. Call this first to discover notes.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const listed = await listKv(env);
        const notes = [];
        for (const k of listed.keys) {
          const raw = await getKv(env, k.name);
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
          content: [
            {
              type: "text",
              text: `Found ${notes.length} note(s):\n${JSON.stringify(notes, null, 2)}`,
            },
          ],
          structuredContent: { notes },
        };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error listing notes: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "get_note",
    {
      description: "Retrieve the full content of a specific note by its unique ID.",
      inputSchema: {
        id: z.string().describe("The unique identifier of the note (e.g. note_123)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      try {
        const raw = await getKv(env, id);
        if (!raw) {
          return {
            content: [
              {
                type: "text",
                text: `Note with id '${id}' not found. Please use list_notes to check valid note IDs.`,
              },
            ],
            isError: true,
          };
        }
        const note = JSON.parse(raw);
        return {
          content: [
            {
              type: "text",
              text: `Note '${note.title}' (${id}):\n\n${note.content}`,
            },
          ],
          structuredContent: { id, ...note },
        };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error retrieving note '${id}': ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "create_note",
    {
      description: "Create a new note with a title and text content. Returns the assigned note ID.",
      inputSchema: {
        title: z.string().min(1).max(100).describe("The title of the note"),
        content: z.string().min(1).describe("The body content of the note"),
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
        await putKv(env, id, JSON.stringify(note));
        return {
          content: [
            {
              type: "text",
              text: `Successfully created note '${title}' with ID '${id}'.`,
            },
          ],
          structuredContent: { id, ...note },
        };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error creating note: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "delete_note",
    {
      description: "Permanently delete a note by its unique ID. This action is destructive and irreversible.",
      inputSchema: {
        id: z.string().describe("The unique identifier of the note to delete"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      try {
        const raw = await getKv(env, id);
        if (!raw) {
          return {
            content: [
              {
                type: "text",
                text: `Cannot delete: Note with id '${id}' does not exist.`,
              },
            ],
            isError: true,
          };
        }
        await deleteKv(env, id);
        return {
          content: [
            {
              type: "text",
              text: `Successfully deleted note with ID '${id}'.`,
            },
          ],
          structuredContent: { deletedId: id },
        };
      } catch (error: any) {
        return {
          content: [{ type: "text", text: `Error deleting note '${id}': ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  return server;
});

export default {
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    currentEnv = env || {};
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
};
