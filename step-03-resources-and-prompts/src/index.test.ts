import { describe, it, expect } from "vitest";
import worker from "./index.js";

describe("Step 03 Resources and Prompts Worker", () => {
  it("returns 404 for non-/mcp paths", async () => {
    const req = new Request("http://localhost/not-found", {
      headers: { "Host": "localhost" },
    });
    const res = await worker.fetch(req, {}, {} as any);
    expect(res.status).toBe(404);
  });

  it("supports tools, resources, and prompts via MCP JSON-RPC", async () => {
    // 1. Create a note via tool
    const createPayload = {
      jsonrpc: "2.0",
      id: "test-create",
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Resource Test Note",
          content: "Testing resource reading and prompts.",
        },
      },
    };

    let req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify(createPayload),
    });

    let res = await worker.fetch(req, {}, {} as any);
    let text = await res.text();
    expect(text).toContain("Resource Test Note");

    // 2. List resources
    const listResourcesPayload = {
      jsonrpc: "2.0",
      id: "test-list-resources",
      method: "resources/list",
      params: {},
    };

    req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify(listResourcesPayload),
    });

    res = await worker.fetch(req, {}, {} as any);
    text = await res.text();
    expect(text).toContain("note://");

    // 3. Get prompt
    const getPromptPayload = {
      jsonrpc: "2.0",
      id: "test-get-prompt",
      method: "prompts/get",
      params: {
        name: "summarize_notes",
        arguments: { tag: "work" },
      },
    };

    req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify(getPromptPayload),
    });

    res = await worker.fetch(req, {}, {} as any);
    text = await res.text();
    expect(text).toContain("Please review my saved notes");
  });
});
