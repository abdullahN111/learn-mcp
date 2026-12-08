import { describe, expect, it } from "vitest";
import worker from "./index.js";

function makeMemoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, val: string) => {
      store.set(key, String(val));
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async () => ({
      keys: Array.from(store.keys()).map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    }),
  } as unknown as KVNamespace;
}

async function callMcp(env: Env, method: string, params: Record<string, unknown>, headers: Record<string, string> = {}) {
  const req = new Request("https://learn-mcp-step-02.abddev.workers.dev/mcp", {
    method: "POST",
    headers: {
      Host: "learn-mcp-step-02.abddev.workers.dev",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const res = await worker.fetch(req, env, {} as ExecutionContext);
  const text = await res.text();
  const line = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
  return { status: res.status, headers: res.headers, json: JSON.parse(line ? line.slice(6) : text) };
}

describe("Step 02 — Tool Design (Notes KV)", () => {
  it("lists tools and supports ChatGPT Origin + Accept: application/json", async () => {
    const env = { NOTES: makeMemoryKv() } as Env;
    const res = await callMcp(env, "tools/list", {}, { Origin: "https://chatgpt.com", Accept: "application/json" });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://chatgpt.com");
    const names = res.json.result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_notes", "get_note", "create_note", "delete_note"]));
  });

  it("creates, gets, lists, and deletes a note cleanly", async () => {
    const env = { NOTES: makeMemoryKv() } as Env;
    const created = await callMcp(env, "tools/call", { name: "create_note", arguments: { title: "Stock Check", content: "Order labels" } });
    const id = created.json.result.structuredContent.id;
    expect(id).toMatch(/^note_/);

    const fetched = await callMcp(env, "tools/call", { name: "get_note", arguments: { id } });
    expect(fetched.json.result.structuredContent.title).toBe("Stock Check");

    const deleted = await callMcp(env, "tools/call", { name: "delete_note", arguments: { id } });
    expect(deleted.json.result.structuredContent.deletedId).toBe(id);

    const missing = await callMcp(env, "tools/call", { name: "get_note", arguments: { id } });
    expect(missing.json.result.isError).toBe(true);
  });
});
