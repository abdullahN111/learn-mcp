import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const handler = createMcpHandler((request, env, ctx) => {
  const server = new McpServer(
    { name: "learn-mcp-step-01", version: "1.0.0" },
    { instructions: "A minimal remote MCP server with greet and get_time tools." }
  );

  server.registerTool(
    "greet",
    {
      description: "Take a required name string and return a friendly greeting.",
      inputSchema: {
        name: z.string().describe("The name of the person to greet"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      return {
        content: [
          {
            type: "text",
            text: `Hello, ${name}! Welcome to the learn-mcp course.`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "get_time",
    {
      description: "Return the current time, optionally in a specified IANA timezone.",
      inputSchema: {
        timezone: z
          .string()
          .optional()
          .describe("Optional IANA timezone (e.g. America/New_York, UTC)"),
      },
      annotations: { readOnlyHint: true },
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
          content: [
            {
              type: "text",
              text: `Current time${timezone ? ` in ${timezone}` : ""}: ${timeString}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: "text",
              text: `Error formatting time for timezone '${timezone}': ${error.message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  return server;
});

export default {
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
};
