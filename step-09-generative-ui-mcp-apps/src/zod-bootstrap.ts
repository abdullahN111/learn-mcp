// Forces esbuild to run zod v4's `init_external()` / `init_schemas2()` at module startup
// before `@modelcontextprotocol/core` evaluates top-level `lazy(() => ...)` schemas.
import { z } from "zod";
if (typeof z?.ZodLazy !== "function") {
  throw new Error("Zod v4 failed to initialize");
}
