import { describe, it, expect } from "vitest";
import worker, {
  ORDER_FORM_URI,
  ORDERS_TABLE_URI,
  SALES_CHART_URI,
} from "./index.js";

async function callMcp(body: Record<string, unknown>, token = "test_admin") {
  const req = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, {}, {} as any);
  const text = await res.text();
  // Streamable HTTP may return SSE (`data: {...}`) or plain JSON
  if (text.trim().startsWith("{")) {
    return { status: res.status, json: JSON.parse(text) };
  }
  const dataLine = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("data: ") && l.includes('"jsonrpc"'));
  return {
    status: res.status,
    json: dataLine ? JSON.parse(dataLine.slice("data: ".length)) : null,
    raw: text,
  };
}

describe("Step 09 Generative UI MCP Apps Worker", () => {
  it("serves OAuth discovery metadata and public DCR", async () => {
    const metaRes = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-authorization-server"),
      {},
      {} as any
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as any;
    expect(meta.code_challenge_methods_supported).toContain("S256");
    expect(meta.token_endpoint_auth_methods_supported).toContain("none");

    const regRes = await worker.fetch(
      new Request("http://localhost/api/auth/oauth2/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Claude Test",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        }),
      }),
      {},
      {} as any
    );
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as any;
    expect(reg.token_endpoint_auth_method).toBe("none");
  });

  it("rejects unauthenticated /mcp requests with 401 and resource_metadata", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/mcp", { method: "POST" }),
      {},
      {} as any
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("oauth-protected-resource");
  });

  it("registers widget-linked tools with standard _meta.ui.resourceUri and preserves Step 08 tools", async () => {
    const { status, json } = await callMcp({
      jsonrpc: "2.0",
      id: "list-tools",
      method: "tools/list",
    });
    expect(status).toBe(200);
    const tools: any[] = json?.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect(byName.get("list_orders")?._meta?.ui?.resourceUri).toBe(ORDERS_TABLE_URI);
    expect(byName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe(SALES_CHART_URI);
    expect(byName.get("open_order_form")?._meta?.ui?.resourceUri).toBe(ORDER_FORM_URI);
    expect(byName.has("create_order")).toBe(true);
    expect(byName.has("search_sales_policy")).toBe(true);
    expect(byName.has("find_products")).toBe(true);
    expect(byName.has("add_policy_document")).toBe(true);
  });

  it("serves self-contained portable React MCP App HTML resources with RESOURCE_MIME_TYPE", async () => {
    const listRes = await callMcp({
      jsonrpc: "2.0",
      id: "list-resources",
      method: "resources/list",
    });
    const resources: any[] = listRes.json?.result?.resources ?? [];
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain(ORDERS_TABLE_URI);
    expect(uris).toContain(SALES_CHART_URI);
    expect(uris).toContain(ORDER_FORM_URI);

    for (const uri of [ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI]) {
      const readRes = await callMcp({
        jsonrpc: "2.0",
        id: `read-${uri}`,
        method: "resources/read",
        params: { uri },
      });
      const content = readRes.json?.result?.contents?.[0];
      expect(content?.mimeType).toBe("text/html;profile=mcp-app");
      expect(content?.text).toContain("<!doctype html>");
      expect(content?.text).toContain('<div id="root"></div>');
      expect(content?.text).toContain('<script type="module">');
      // Must stay portable: no ChatGPT-specific window.openai or external CDN script fetches
      expect(content?.text).not.toContain("window.openai");
      expect(content?.text).not.toContain("esm.sh");
    }
  });

  it("enforces tenant isolation across widget tools and order creation", async () => {
    const acmeOrders = await callMcp(
      {
        jsonrpc: "2.0",
        id: "acme-orders",
        method: "tools/call",
        params: { name: "list_orders", arguments: { limit: 10 } },
      },
      "test_member"
    );
    const acmeData = JSON.parse(acmeOrders.json.result.content[0].text);
    expect(acmeData.orgId).toBe("org_acme");

    const entOrders = await callMcp(
      {
        jsonrpc: "2.0",
        id: "ent-orders",
        method: "tools/call",
        params: { name: "list_orders", arguments: { limit: 10 } },
      },
      "test_enterprise"
    );
    const entData = JSON.parse(entOrders.json.result.content[0].text);
    expect(entData.orgId).toBe("org_enterprise");

    const chartRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: "sales-chart",
        method: "tools/call",
        params: { name: "get_sales_summary", arguments: { group_by: "product" } },
      },
      "test_admin"
    );
    const chartData = JSON.parse(chartRes.json.result.content[0].text);
    expect(chartData.group_by).toBe("product");
    expect(chartData.orgId).toBe("org_acme");

    const formRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: "order-form",
        method: "tools/call",
        params: { name: "open_order_form", arguments: {} },
      },
      "test_enterprise"
    );
    const formData = JSON.parse(formRes.json.result.content[0].text);
    expect(formData.orgId).toBe("org_enterprise");

    const createRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: "create-order",
        method: "tools/call",
        params: {
          name: "create_order",
          arguments: {
            customer_id: "cust_ent_apex",
            items: [{ product_id: "prod_mouse", quantity: 2, unit_price: 29.99 }],
          },
        },
      },
      "test_enterprise"
    );
    const created = JSON.parse(createRes.json.result.content[0].text);
    expect(created.status).toBe("created");
    expect(created.orgId).toBe("org_enterprise");
    expect(created.total_amount).toBe(59.98);
  });

  it("preserves Step 08 semantic search and admin role guard", async () => {
    const searchRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: "search-policy",
        method: "tools/call",
        params: { name: "search_sales_policy", arguments: { query: "return policy" } },
      },
      "test_member"
    );
    expect(searchRes.json.result.isError).toBeFalsy();

    const forbiddenRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: "add-policy-member",
        method: "tools/call",
        params: {
          name: "add_policy_document",
          arguments: { document_id: "test_doc", text: "Unauthorized policy attempt by member." },
        },
      },
      "test_member"
    );
    expect(forbiddenRes.json.result.isError).toBe(true);
  });
});
