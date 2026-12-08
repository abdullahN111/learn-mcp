import { hasHyperdriveBinding, hasTenantDatabase } from "./tenant-db.js";
import { hasAuthSecret } from "./security.js";
import { hasStripeConfigured } from "./billing.js";

export const SERVER_NAME = "learn-mcp-step-21";
export const PRODUCT_NAME = "Stockroom Inventory";
export const DEFAULT_SERVER_VERSION = "2.1.0";

export interface HealthPayload {
  status: "ok";
  server: string;
  product: string;
  version: string;
  environment: string;
  timestamp: string;
}

export interface ReadinessPayload {
  status: "ready" | "degraded";
  server: string;
  product: string;
  version: string;
  environment: string;
  timestamp: string;
  checks: {
    d1_auth_binding: boolean;
    hyperdrive_binding: boolean;
    user_state_do_binding: boolean;
    stock_imports_queue_binding: boolean;
    domain_events_queue_binding: boolean;
    po_approval_workflow_binding: boolean;
    auth_secret_configured: boolean;
    stripe_test_mode_configured: boolean;
  };
  missing: string[];
}

export function buildHealthPayload(env: Record<string, any> | undefined): HealthPayload {
  return {
    status: "ok",
    server: SERVER_NAME,
    product: PRODUCT_NAME,
    version: String(env?.SERVER_VERSION || DEFAULT_SERVER_VERSION),
    environment: String(env?.APP_ENV || "development"),
    timestamp: new Date().toISOString(),
  };
}

export function buildReadinessPayload(env: Record<string, any> | undefined): ReadinessPayload {
  const checks = {
    d1_auth_binding: Boolean(env?.DB),
    hyperdrive_binding: hasHyperdriveBinding(env) || hasTenantDatabase(env),
    user_state_do_binding: Boolean(env?.USER_STATE),
    stock_imports_queue_binding: Boolean(env?.STOCK_IMPORTS_QUEUE),
    domain_events_queue_binding: Boolean(env?.DOMAIN_EVENTS_QUEUE),
    po_approval_workflow_binding: Boolean(env?.PO_APPROVAL_WORKFLOW),
    auth_secret_configured: hasAuthSecret(env),
    stripe_test_mode_configured: hasStripeConfigured(env),
  };

  const missing = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([key]) => key);

  return {
    status: missing.length === 0 ? "ready" : "degraded",
    server: SERVER_NAME,
    product: PRODUCT_NAME,
    version: String(env?.SERVER_VERSION || DEFAULT_SERVER_VERSION),
    environment: String(env?.APP_ENV || "development"),
    timestamp: new Date().toISOString(),
    checks,
    missing,
  };
}
