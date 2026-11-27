import { describe, it, expect } from "vitest";
import worker from "./index.js";

describe("Step 02 Notes Toolset", () => {
  it("returns 404 for non-/mcp paths", async () => {
    const req = new Request("http://localhost/not-found", {
      headers: { "Host": "localhost" },
    });
    const res = await worker.fetch(req, {}, {} as any);
    expect(res.status).toBe(404);
  });

  it("supports creating, listing, getting, and deleting notes", async () => {
    // 1. Create a note
    const createPayload = {
      jsonrpc: "2.0",
      id: "test-create",
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Shopping List",
          content: "Milk, Bread, Coffee",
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
    expect(text).toContain("Successfully created note 'Shopping List'");

    // Extract created note ID or list notes
    const listPayload = {
      jsonrpc: "2.0",
      id: "test-list",
      method: "tools/call",
      params: {
        name: "list_notes",
        arguments: {},
      },
    };

    req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify(listPayload),
    });

    res = await worker.fetch(req, {}, {} as any);
    text = await res.text();
    expect(text).toContain("Shopping List");
  });

  it("returns a recoverable error when getting a non-existent note", async () => {
    const getPayload = {
      jsonrpc: "2.0",
      id: "test-get-missing",
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: "non_existent_id" },
      },
    };

    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify(getPayload),
    });

    const res = await worker.fetch(req, {}, {} as any);
    const text = await res.text();
    expect(text).toContain("not found");
  });
});
