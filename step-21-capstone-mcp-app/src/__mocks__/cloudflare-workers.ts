/**
 * Minimal Node test shim for "cloudflare:workers" used ONLY by Vitest via vitest.config.ts alias.
 * In Cloudflare Workers runtime (wrangler dev / wrangler deploy), the real built-in
 * "cloudflare:workers" module is used instead.
 */
export class WorkflowEntrypoint<Env = unknown, Params = unknown> {
  protected ctx: unknown;
  protected env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  async run(_event: Readonly<{ payload: Readonly<Params>; timestamp: Date; instanceId: string }>, _step: unknown): Promise<unknown> {
    throw new Error("WorkflowEntrypoint.run must be implemented by subclass");
  }
}

export class DurableObject<Env = unknown> {
  protected ctx: unknown;
  protected env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
