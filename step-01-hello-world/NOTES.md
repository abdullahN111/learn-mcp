# Step 01: Notes & Implementation Summary

- **What was built:** A minimal remote MCP server in TypeScript running on Cloudflare Workers, serving `/mcp` via Streamable HTTP using Cloudflare's stateless `createMcpHandler` and MCP SDK v2.
- **Tools implemented:**
  1. `greet`: takes a required `name` string and returns a personalized greeting.
  2. `get_time`: takes an optional IANA `timezone` string and returns the formatted current time.
- **Statelessness design:** The `McpServer` instance is created inside the factory function on every request rather than at module scope. This prevents state leakage across concurrent requests from different users/clients.
- **How to run locally:**
  ```bash
  npm install
  npm run dev
  ```
- **How to test:**
  ```bash
  npm test
  ```
- **How to deploy:**
  ```bash
  npm run deploy
  ```
