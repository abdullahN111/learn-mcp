# Step 03: Resources and Prompts — Notes & Implementation Summary

- **What was built:** Expanded the notes server with the other two MCP primitives: **Resources** (exposing notes at `note://{id}` with dynamic templates and `resources/list` / `resources/read`) and **Prompts** (adding the `summarize_notes` prompt with arguments).
- **The Three Primitives & Who Controls Each:**
  1. **Tools:** Controlled by the **model** (Claude/ChatGPT decides when to call them based on descriptions and schemas).
  2. **Resources:** Controlled by the **host app or user** (attached as context data via URIs without model tool-calling loops).
  3. **Prompts:** Controlled by the **user** (surfaced as canned menu items or slash commands).
- **Why Prompts Have Mostly Been Superseded:**
  - MCP prompts are parameterized message templates. However, argument types are restricted (string-only), and they lack dynamic capabilities.
  - In modern MCP architecture (and Step 10), **Skills over MCP (`skill://` resources and model-loaded instructions)** have largely taken over because the model can discover and load them contextually when needed, providing superior flexibility across clients.
- **List-Changed Notifications:** Configured `server.server.sendResourceListChanged()` on note creation and deletion to notify subscribed clients.
- **How to test:**
  ```bash
  cd step-03-resources-and-prompts
  npm install --legacy-peer-deps
  npx vitest run
  ```
- **How to deploy:**
  ```bash
  npx wrangler deploy
  ```
