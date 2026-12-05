import { AsyncLocalStorage } from "node:async_hooks";
import { redactSecrets } from "./security.js";

export type LogLevel = "info" | "warn" | "error";

export type LogOutcome =
  | "ok"
  | "error"
  | "denied"
  | "rate_limited"
  | "elicitation_requested";

export interface StructuredLogRecord {
  timestamp: string;
  level: LogLevel;
  event: string;
  request_id?: string;
  trace_id?: string;
  span_id?: string;
  parent_span_id?: string;
  org_id?: string;
  user_id?: string;
  role?: string;
  tool?: string;
  method?: string;
  duration_ms?: number;
  outcome?: LogOutcome;
  error_type?: string;
  detail?: string;
  attributes?: Record<string, string | number | boolean | null>;
}

export interface TraceSpanRecord {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  name: string;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  status: "ok" | "error";
  error_type: string | null;
  org_id?: string;
  user_id?: string;
  request_id?: string;
  attributes: Record<string, string | number | boolean | null>;
}

interface TraceContext {
  traceId: string;
  spanId: string;
  requestId?: string;
  orgId?: string;
  userId?: string;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();

export class InMemoryObservabilitySink {
  readonly logs: StructuredLogRecord[] = [];
  readonly spans: TraceSpanRecord[] = [];

  clear(): void {
    this.logs.length = 0;
    this.spans.length = 0;
  }
}

export const testObservabilitySink = new InMemoryObservabilitySink();

export function resetTestObservability(): void {
  testObservabilitySink.clear();
}

export function getActiveTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function sanitizeAttributes(
  attrs: Record<string, unknown> | undefined,
  env?: Record<string, any>
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (!attrs) return out;
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) continue;
    if (val === null || typeof val === "number" || typeof val === "boolean") {
      out[key] = val;
    } else if (typeof val === "string") {
      out[key] = redactSecrets(val, env).slice(0, 200);
    } else {
      out[key] = redactSecrets(JSON.stringify(val), env).slice(0, 200);
    }
  }
  return out;
}

export function classifyErrorType(error: unknown): string {
  if (!error) return "unknown_error";
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (msg.includes("rate limit")) return "rate_limit_exceeded";
    if (msg.includes("forbidden") || msg.includes("insufficient_scope")) return "authorization_denied";
    if (msg.includes("unauthorized") || msg.includes("token")) return "authentication_failed";
    if (msg.includes("rls") || msg.includes("tenant") || msg.includes("database") || msg.includes("neon")) {
      return "database_error";
    }
    if (msg.includes("timeout") || msg.includes("timed out")) return "timeout_error";
    if (msg.includes("validation") || msg.includes("invalid")) return "validation_error";
    return error.name || "Error";
  }
  return "unexpected_error";
}

/**
 * Emits a structured single-line JSON log record compatible with Cloudflare Workers Logs.
 * Every string field is scrubbed through `redactSecrets` so connection strings, Bearer
 * tokens, JWTs, API keys, and raw personal data never enter logs.
 */
export function logStructured(
  input: Omit<StructuredLogRecord, "timestamp"> & { timestamp?: string },
  env?: Record<string, any>
): StructuredLogRecord {
  const active = traceStorage.getStore();
  const record: StructuredLogRecord = {
    timestamp: input.timestamp ?? new Date().toISOString(),
    level: input.level,
    event: input.event,
    ...(input.request_id || active?.requestId
      ? { request_id: input.request_id ?? active?.requestId }
      : {}),
    ...(input.trace_id || active?.traceId ? { trace_id: input.trace_id ?? active?.traceId } : {}),
    ...(input.span_id || active?.spanId ? { span_id: input.span_id ?? active?.spanId } : {}),
    ...(input.parent_span_id ? { parent_span_id: input.parent_span_id } : {}),
    ...(input.org_id || active?.orgId ? { org_id: input.org_id ?? active?.orgId } : {}),
    ...(input.user_id || active?.userId ? { user_id: input.user_id ?? active?.userId } : {}),
    ...(input.role ? { role: input.role } : {}),
    ...(input.tool ? { tool: input.tool } : {}),
    ...(input.method ? { method: input.method } : {}),
    ...(typeof input.duration_ms === "number"
      ? { duration_ms: Math.max(0, Math.round(input.duration_ms)) }
      : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    ...(input.error_type ? { error_type: redactSecrets(input.error_type, env).slice(0, 80) } : {}),
    ...(input.detail ? { detail: redactSecrets(input.detail, env).slice(0, 300) } : {}),
    ...(input.attributes ? { attributes: sanitizeAttributes(input.attributes, env) } : {}),
  };

  testObservabilitySink.logs.push(record);
  if (testObservabilitySink.logs.length > 1000) {
    testObservabilitySink.logs.shift();
  }

  const line = JSON.stringify(record);
  if (record.level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }

  return record;
}

/**
 * Wraps an async operation in a custom trace span (`db.tenant_tx`, `queue.publish`,
 * `queue.consume`, `workflow.start`, `workflow.step`, `mcp.tool`, etc.) and emits a
 * structured `trace.span` record linked by `trace_id` and `parent_span_id`.
 */
export async function withSpan<T>(
  name: string,
  options: {
    traceId?: string;
    requestId?: string;
    orgId?: string;
    userId?: string;
    attributes?: Record<string, unknown>;
    env?: Record<string, any>;
  },
  fn: (span: { traceId: string; spanId: string }) => Promise<T>
): Promise<T> {
  const parent = traceStorage.getStore();
  const traceId = options.traceId ?? parent?.traceId ?? generateId("tr");
  const spanId = generateId("sp");
  const parentSpanId = parent?.spanId ?? null;
  const requestId = options.requestId ?? parent?.requestId;
  const orgId = options.orgId ?? parent?.orgId;
  const userId = options.userId ?? parent?.userId;

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const safeAttrs = sanitizeAttributes(options.attributes, options.env);

  const nextCtx: TraceContext = {
    traceId,
    spanId,
    requestId,
    orgId,
    userId,
  };

  return traceStorage.run(nextCtx, async () => {
    try {
      const result = await fn({ traceId, spanId });
      const endedMs = Date.now();
      const spanRecord: TraceSpanRecord = {
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: parentSpanId,
        name,
        started_at: startedAt,
        ended_at: new Date(endedMs).toISOString(),
        duration_ms: Math.max(0, endedMs - startedMs),
        status: "ok",
        error_type: null,
        org_id: orgId,
        user_id: userId,
        request_id: requestId,
        attributes: safeAttrs,
      };
      testObservabilitySink.spans.push(spanRecord);
      if (testObservabilitySink.spans.length > 1000) {
        testObservabilitySink.spans.shift();
      }
      logStructured(
        {
          level: "info",
          event: "trace.span",
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: parentSpanId ?? undefined,
          request_id: requestId,
          org_id: orgId,
          user_id: userId,
          duration_ms: spanRecord.duration_ms,
          outcome: "ok",
          attributes: { span_name: name, ...safeAttrs },
        },
        options.env
      );
      return result;
    } catch (error) {
      const endedMs = Date.now();
      const errorType = classifyErrorType(error);
      const spanRecord: TraceSpanRecord = {
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: parentSpanId,
        name,
        started_at: startedAt,
        ended_at: new Date(endedMs).toISOString(),
        duration_ms: Math.max(0, endedMs - startedMs),
        status: "error",
        error_type: errorType,
        org_id: orgId,
        user_id: userId,
        request_id: requestId,
        attributes: safeAttrs,
      };
      testObservabilitySink.spans.push(spanRecord);
      if (testObservabilitySink.spans.length > 1000) {
        testObservabilitySink.spans.shift();
      }
      logStructured(
        {
          level: "error",
          event: "trace.span",
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: parentSpanId ?? undefined,
          request_id: requestId,
          org_id: orgId,
          user_id: userId,
          duration_ms: spanRecord.duration_ms,
          outcome: "error",
          error_type: errorType,
          attributes: { span_name: name, ...safeAttrs },
        },
        options.env
      );
      throw error;
    }
  });
}
