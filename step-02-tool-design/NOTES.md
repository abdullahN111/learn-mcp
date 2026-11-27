# Step 02: Notes & Implementation Summary

- **What was built:** Refactored the remote MCP server into a well-designed notes toolset (`list_notes`, `get_note`, `create_note`, `delete_note`) backed by Cloudflare Workers KV (`NOTES` binding) with an in-memory fallback for local testing.
- **Tool Design Highlights:**
  - **Descriptions as Prompts:** Clear, descriptive tool guidance instructing the model on workflow order (e.g., calling `list_notes` first to discover IDs).
  - **Schemas as Guardrails:** Strict Zod input validation (`title` min/max lengths, required fields, explicit argument descriptions).
  - **Structured Content & Annotations:** Returns both machine-readable `structuredContent` and human-readable text summaries, with appropriate `readOnlyHint` and `destructiveHint` annotations.
  - **Recoverable Errors:** Clear, actionable error messages returned on missing notes or invalid input rather than opaque exceptions.
- **Comparison:** Included `src/bad_design.ts` contrasting a vague, loosely-typed tool against the well-designed notes toolset.
- **How to run tests:**
  ```bash
  cd step-02-tool-design
  npm install --legacy-peer-deps
  npx vitest run
  ```
- **How to deploy:**
  ```bash
  npx wrangler deploy
  ```
