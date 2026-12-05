import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": path.resolve(process.cwd(), "src/__mocks__/cloudflare-workers.ts"),
    },
  },
  test: {
    environment: "node",
  },
});
