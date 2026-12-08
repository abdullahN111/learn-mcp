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
  const req = new Request("https://learn-mcp-step-03.abddev.workers.dev/mcp", {
    method: "POST",
    headers: {
      Host: "learn-mcp-step-03.abddev.workers.dev",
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

describe("Step 03 — Resources & Prompts (Isolated KV)", () => {
  it("exposes tools, note://{id} resources, and summarize_notes prompt with ChatGPT CORS", async () => {
    const env = { NOTES: makeMemoryKv() } as Env;
    const created = await callMcp(
      env,
      "tools/call",
      { name: "create_note", arguments: { title: "Q4 Notes", content: "Restock scanners" } },
      { Origin: "https://chatgpt.com", Accept: "application/json" }
    );
    expect(created.status).toBe(200);
    const id = created.json.result.structuredContent.id;

    const readRes = await callMcp(env, "resources/read", { uri: `note://${id}` });
    expect(readRes.json.result.contents[0].text).toContain("Restock scanners");

    const promptRes = await callMcp(env, "prompts/get", { name: "summarize_notes", arguments: { tag: "Q4" } });
    expect(promptRes.json.result.messages[0].content.text).toContain("Q4");
  });
});
