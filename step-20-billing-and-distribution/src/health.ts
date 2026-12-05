import { hasTenantDatabase } from "./tenant-db.js";
import { hasAuthSecret } from "./security.js";
import { hasStripeConfigured } from "./billing.js";

export const SERVER_NAME = "learn-mcp-step-20";
export const DEFAULT_SERVER_VERSION = "1.20.0";

export interface HealthPayload {
  status: "ok";
  server: string;
  version: string;
  environment: string;
  timestamp: string;
}

export interface ReadinessPayload {
  status: "ready" | "degraded";
  server: string;
  version: string;
  environment: string;
  timestamp: string;
  checks: {
    d1_auth_binding: boolean;
    user_state_do_binding: boolean;
    order_imports_queue_binding: boolean;
    domain_events_queue_binding: boolean;
    sales_report_workflow_binding: boolean;
    database_url_configured: boolean;
    auth_secret_configured: boolean;
    stripe_test_mode_configured: boolean;
  };
  missing: string[];
}

export function buildHealthPayload(env: Record<string, any> | undefined): HealthPayload {
  return {
    status: "ok",
    server: SERVER_NAME,
    version: String(env?.SERVER_VERSION || DEFAULT_SERVER_VERSION),
    environment: String(env?.APP_ENV || "development"),
    timestamp: new Date().toISOString(),
  };
}

/**
 * Verifies that all required Cloudflare bindings and secrets are configured for
 * the current environment WITHOUT ever reading or exposing raw secret values
 * (delegates secret presence checks to `src/tenant-db.ts` and `src/security.ts`).
 */
export function buildReadinessPayload(env: Record<string, any> | undefined): ReadinessPayload {
  const checks = {
    d1_auth_binding: Boolean(env?.DB),
    user_state_do_binding: Boolean(env?.USER_STATE),
    order_imports_queue_binding: Boolean(env?.ORDER_IMPORTS_QUEUE),
    domain_events_queue_binding: Boolean(env?.DOMAIN_EVENTS_QUEUE),
    sales_report_workflow_binding: Boolean(env?.SALES_REPORT_WORKFLOW),
    database_url_configured: hasTenantDatabase(env),
    auth_secret_configured: hasAuthSecret(env),
    stripe_test_mode_configured: hasStripeConfigured(env),
  };

  const missing = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([key]) => key);

  return {
    status: missing.length === 0 ? "ready" : "degraded",
    server: SERVER_NAME,
    version: String(env?.SERVER_VERSION || DEFAULT_SERVER_VERSION),
    environment: String(env?.APP_ENV || "development"),
    timestamp: new Date().toISOString(),
    checks,
    missing,
  };
}
