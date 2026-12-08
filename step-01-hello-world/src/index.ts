import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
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

const handler = createMcpHandler(
  () => {
    const server = new McpServer(
      { name: "learn-mcp-step-01", version: "1.1.0" },
      { instructions: "A minimal remote MCP server with greet and get_time tools." }
    );

    server.registerTool(
      "greet",
      {
        title: "Greet User",
        description: "Take a required name string and return a friendly greeting.",
        inputSchema: withJsonSchema(
          z.object({
            name: z.string().trim().min(1).max(120).describe("The name of the person to greet"),
          })
        ),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      async ({ name }) => ({
        content: [{ type: "text", text: `Hello, ${name}! Welcome to the Stockroom MCP bootcamp.` }],
        structuredContent: { greeting: `Hello, ${name}!` },
      })
    );

    server.registerTool(
      "get_time",
      {
        title: "Get Current Time",
        description: "Return the current time, optionally in a specified IANA timezone.",
        inputSchema: withJsonSchema(
          z.object({
            timezone: z
              .string()
              .trim()
              .max(64)
              .optional()
              .describe("Optional IANA timezone (e.g. America/New_York, UTC)"),
          })
        ),
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async ({ timezone }) => {
        try {
          const options: Intl.DateTimeFormatOptions = {
            dateStyle: "full",
            timeStyle: "long",
            ...(timezone ? { timeZone: timezone } : {}),
          };
          const timeString = new Intl.DateTimeFormat("en-US", options).format(new Date());
          return {
            content: [{ type: "text", text: `Current time${timezone ? ` in ${timezone}` : ""}: ${timeString}` }],
            structuredContent: { timezone: timezone ?? "UTC", time: timeString },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text: `Invalid timezone '${timezone}': ${msg}` }],
            isError: true,
          };
        }
      }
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

function addCorsHeaders(res: Response, origin: string | null): Response {
  if (!origin) return res;
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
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
      const res = await handler(normalizeMcpRequest(request), env, ctx);
      return addCorsHeaders(res, reqOrigin);
    }

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", server: "learn-mcp-step-01" });
    }
    return new Response("Not found", { status: 404 });
  },
};
