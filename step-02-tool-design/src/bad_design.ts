import { z } from "zod";

/**
 * Deliberately badly designed tool example.
 * Issues:
 * - Vague name ("do_stuff")
 * - Missing or empty description (the model doesn't know when to call it)
 * - Loose schema (accepts arbitrary untyped objects)
 * - No error handling or structured output
 */
export const badToolDefinition = {
  name: "do_stuff",
  description: "", // No description
  inputSchema: {
    data: z.any().describe("anything"), // Loose schema
  },
};
