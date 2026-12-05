/**
 * Step 21 Capstone — Stockroom Inventory & Purchasing MCP App (`learn-mcp-step-21`)
 *
 * Complete, multi-tenant remote MCP server on Cloudflare Workers + Neon Postgres (3NF + forced RLS)
 * + D1 Auth + Durable Objects + Queues + Workflows + Skills over MCP + MCP Apps Generative UI
 * + Stripe Test-Mode Billing + Full Security Hardening & Observability.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, inputRequired, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import * as z from "zod/v4";

import { hasTenantDatabase, runTenantTransaction } from "./tenant-db.js";
import {
  ALL_SCOPES,
  authorizeToolCall,
  CONFIRMATION_TTL_MS,
  defaultScopesForRole,
  frameUntrustedText,
  isManagerRole,
  listAuditLogsForOrg,
  recordAuditLog,
  redactSecrets,
  resetTestSecurity,
  safeErrorMessage,
  sealConfirmationState,
  signAccessToken,
  testAuditLogStore,
  UNTRUSTED_DATA_NOTICE,
  validateOriginHeader,
  verifyAccessToken,
  verifyConfirmationState,
} from "./security.js";
import { buildHealthPayload, buildReadinessPayload, DEFAULT_SERVER_VERSION, SERVER_NAME } from "./health.js";
import { logStructured, resetTestObservability, testObservabilitySink, withSpan } from "./observability.js";
import {
  callAddToPoDraft,
  callCheckRateLimit,
  callClearPoDraft,
  callConsumeMonthlyUsage,
  callGetCompanyWebhookConfig,
  callGetMonthlyUsage,
  callGetPoDraft,
  callSetCompanyWebhookConfig,
  companyEventsObjectName,
  companyUsageObjectName,
  getCompanyEventsStub,
  getCompanyUsageStub,
  getUserStateStub,
  InMemoryUserStateNamespace,
  InventoryUserState,
  userStateObjectName,
  type UserStateNamespaceLike,
} from "./user-state.js";
import {
  addKnowledgePassageForOrg,
  addSupplierForOrg,
  defaultPanelsForInventoryIntent,
  getPurchaseOrderForOrg,
  listInventoryForOrg,
  listPurchaseOrdersForOrg,
  listSuppliersForOrg,
  loadPlaybookForOrg,
  resetTestInventory,
  savePlaybookForOrg,
  searchSupplierTermsForOrg,
  semanticScore,
  testInvStore,
  type DashboardIntent,
  type DashboardPanelId,
  type MovementType,
  type PoStatus,
} from "./inventory-data.js";
import {
  InMemoryPoWorkflowBinding,
  PO_APPROVAL_EVENT_TYPE,
  PO_DELIVERY_EVENT_TYPE,
  PO_WORKFLOW_NAME,
  PurchaseOrderApprovalWorkflow,
  testPoWorkflow,
  type PoWorkflowParams,
  type WorkflowBindingLike,
} from "./po-workflow.js";
import {
  createStockImportJob,
  getStockImportJob,
  handleStockImportQueue,
  InMemoryQueue,
  parseStockCsv,
  resetTestStockImports,
  STOCK_IMPORTS_QUEUE_NAME,
  testStockImportStore,
  type MessageBatchLike,
  type StockImportQueueMessage,
} from "./stock-imports.js";
import {
  buildInventoryEvent,
  EVENTS_DLQ_NAME,
  EVENTS_EXTENSION_ID,
  EVENTS_QUEUE_NAME,
  handleInventoryEventsQueue,
  insertOutboxEventInTx,
  listEventsForOrg,
  publishEventsToQueue,
  resetTestEvents,
  testEventStore,
  validateWebhookUrl,
  type InventoryEventQueueMessage,
  type InventoryEventType,
  type TenantEnvelope,
} from "./events.js";
import {
  attachInventorySkills,
  companyPlaybookUri,
  SHARED_SKILL_URI,
} from "./skills/playbook.js";
import {
  createCompanyCheckoutSession,
  getCompanySubscription,
  handleStripeWebhookRequest,
  isChatGptNonMonetized,
  resetTestBilling,
  signStripeWebhookPayload,
  testBillingStore,
  verifyStripeWebhookSignature,
} from "./billing.js";
import {
  INVENTORY_DASHBOARD_HTML,
  PLAN_USAGE_HTML,
  PO_CARD_HTML,
  REORDER_FORM_HTML,
  STOCK_TABLE_HTML,
} from "./widgets/generated.js";

// Re-export Cloudflare classes & test utilities
export {
  InventoryUserState,
  PurchaseOrderApprovalWorkflow,
  InMemoryUserStateNamespace,
  InMemoryPoWorkflowBinding,
  InMemoryQueue,
  PO_APPROVAL_EVENT_TYPE,
  PO_DELIVERY_EVENT_TYPE,
  PO_WORKFLOW_NAME,
  STOCK_IMPORTS_QUEUE_NAME,
  EVENTS_QUEUE_NAME,
  EVENTS_EXTENSION_ID,
  SHARED_SKILL_URI,
  companyPlaybookUri,
  userStateObjectName,
  companyUsageObjectName,
  companyEventsObjectName,
  signAccessToken,
  sealConfirmationState,
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
  validateWebhookUrl,
  redactSecrets,
  logStructured,
  withSpan,
  UNTRUSTED_DATA_NOTICE,
  testInvStore,
  testAuditLogStore,
  testBillingStore,
  testEventStore,
  testStockImportStore,
  testObservabilitySink,
  testPoWorkflow,
  resetTestInventory,
  resetTestSecurity,
  resetTestBilling,
  resetTestEvents,
  resetTestStockImports,
  resetTestObservability,
};

// MCP Apps UI Resource URIs
export const STOCK_TABLE_URI = "ui://stockroom-inv/stock-table.html";
export const REORDER_FORM_URI = "ui://stockroom-inv/reorder-form.html";
export const PO_CARD_URI = "ui://stockroom-inv/po-card.html";
export const INVENTORY_DASHBOARD_URI = "ui://stockroom-inv/inventory-dashboard.html";
export const PLAN_USAGE_URI = "ui://stockroom-inv/plan-usage.html";

const WRITEOFF_CONFIRM_THRESHOLD = 25;
const CLIENT_CAPABILITIES_META_KEY = "clientCapabilities";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  scopes: string[];
  requestId: string;
  tier: "shared" | "enterprise";
}

interface RequestStore {
  tenant: TenantContext;
  env: Record<string, any>;
  serverOrigin: string;
}

const contextStorage = new AsyncLocalStorage<RequestStore>();
const fallbackUserStateNamespace = new InMemoryUserStateNamespace();

export function resetFallbackUserStates(): void {
  fallbackUserStateNamespace.clear();
  testPoWorkflow.clear();
}

function getStore(): RequestStore {
  const s = contextStorage.getStore();
  if (!s) throw new Error("Missing request context");
  return s;
}

function resolveUserStateNamespace(env?: Record<string, any>): UserStateNamespaceLike {
  return (env?.USER_STATE as UserStateNamespaceLike | undefined) ?? fallbackUserStateNamespace;
}

function resolvePoWorkflow(env?: Record<string, any>): WorkflowBindingLike<PoWorkflowParams> {
  const binding = (env?.PO_APPROVAL_WORKFLOW as WorkflowBindingLike<PoWorkflowParams> | undefined) ?? testPoWorkflow;
  if (binding === testPoWorkflow) {
    testPoWorkflow.setEnvGetter(() => env ?? {});
  }
  return binding;
}

function withJsonSchema<T extends z.ZodType>(
  schema: T
): StandardSchemaWithJSON<z.input<T>, z.output<T>> {
  const base = schema["~standard"];
  const toJson = () => z.toJSONSchema(schema) as Record<string, unknown>;
  return {
    "~standard": {
      ...base,
      jsonSchema: {
        input: toJson,
        output: toJson,
      },
    },
  } as unknown as StandardSchemaWithJSON<z.input<T>, z.output<T>>;
}

function textAndStructured(payload: Record<string, unknown>, resourceUri?: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(resourceUri ? { _meta: { ui: { resourceUri } } } : {}),
  };
}

async function requireSealedConfirmation(params: {
  tool: string;
  args: Record<string, unknown>;
  confirmWord: string;
  summary: string;
  confirmationToken?: string;
  confirmText?: string;
  ctx?: any;
}): Promise<{ confirmed: true } | { confirmed: false; result: any }> {
  const { tenant, env } = getStore();

  // 1. Native MCP 2026-07-28 form-mode elicitation retry carrying requestState + inputResponses
  const echoedState: string | undefined =
    typeof params.ctx?.mcpReq?.requestState === "function" ? params.ctx.mcpReq.requestState() : undefined;
  if (echoedState) {
    const verified = await verifyConfirmationState(env, echoedState, {
      orgId: tenant.orgId,
      userId: tenant.userId,
      tool: params.tool,
      args: params.args,
    });
    if (!verified.ok) {
      await recordAuditLog(env, {
        orgId: tenant.orgId,
        userId: tenant.userId,
        role: tenant.role,
        requestId: tenant.requestId,
        toolName: params.tool,
        outcome: "denied",
        reason: verified.reason,
      });
      return {
        confirmed: false,
        result: { content: [{ type: "text", text: `Confirmation refused: ${verified.reason}` }], isError: true },
      };
    }
    const respText = String(params.ctx?.mcpReq?.inputResponses?.confirm?.confirm_text ?? "").trim();
    if (respText !== verified.payload.confirmWord) {
      return {
        confirmed: false,
        result: {
          content: [{ type: "text", text: `Confirmation refused: confirm_text must equal '${verified.payload.confirmWord}'.` }],
          isError: true,
        },
      };
    }
    await recordAuditLog(env, {
      orgId: tenant.orgId,
      userId: tenant.userId,
      role: tenant.role,
      requestId: tenant.requestId,
      toolName: params.tool,
      outcome: "confirmed",
      metadata: { mode: "native_elicitation" },
    });
    return { confirmed: true };
  }

  // 2. Two-call fallback for clients without native elicitation
  if (params.confirmationToken) {
    const verified = await verifyConfirmationState(env, params.confirmationToken, {
      orgId: tenant.orgId,
      userId: tenant.userId,
      tool: params.tool,
      args: params.args,
    });
    if (!verified.ok) {
      await recordAuditLog(env, {
        orgId: tenant.orgId,
        userId: tenant.userId,
        role: tenant.role,
        requestId: tenant.requestId,
        toolName: params.tool,
        outcome: "denied",
        reason: verified.reason,
      });
      return {
        confirmed: false,
        result: { content: [{ type: "text", text: `Confirmation refused: ${verified.reason}` }], isError: true },
      };
    }
    if ((params.confirmText ?? "").trim() !== verified.payload.confirmWord) {
      return {
        confirmed: false,
        result: {
          content: [{ type: "text", text: `Confirmation refused: confirm_text must match '${verified.payload.confirmWord}' exactly.` }],
          isError: true,
        },
      };
    }
    await recordAuditLog(env, {
      orgId: tenant.orgId,
      userId: tenant.userId,
      role: tenant.role,
      requestId: tenant.requestId,
      toolName: params.tool,
      outcome: "confirmed",
      metadata: { mode: "two_call_fallback" },
    });
    return { confirmed: true };
  }

  // 3. First call -> issue HMAC-sealed state bound to (orgId, userId, tool, argsHash, 5m)
  const sealed = await sealConfirmationState(env, {
    orgId: tenant.orgId,
    userId: tenant.userId,
    tool: params.tool,
    args: params.args,
    confirmWord: params.confirmWord,
  });

  await recordAuditLog(env, {
    orgId: tenant.orgId,
    userId: tenant.userId,
    role: tenant.role,
    requestId: tenant.requestId,
    toolName: params.tool,
    outcome: "elicitation_requested",
    metadata: { confirm_word: params.confirmWord },
  });

  const clientCaps = params.ctx?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META_KEY] as Record<string, any> | undefined;
  if (clientCaps?.elicitation) {
    return {
      confirmed: false,
      result: inputRequired({
        requestState: sealed,
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${params.summary} Type '${params.confirmWord}' to confirm (expires in 5 minutes).`,
            requestedSchema: {
              type: "object",
              properties: {
                confirm_text: {
                  type: "string",
                  title: "Confirmation text",
                  description: `Type '${params.confirmWord}' exactly.`,
                },
              },
              required: ["confirm_text"],
            },
          }),
        },
      }),
    };
  }

  const fallbackPayload = {
    requires_confirmation: true,
    tool: params.tool,
    summary: params.summary,
    expected_confirm_text: params.confirmWord,
    confirmation_token: sealed,
    expires_in_seconds: Math.floor(CONFIRMATION_TTL_MS / 1000),
    instructions: `Call '${params.tool}' again with the exact same arguments plus confirmation_token and confirm_text='${params.confirmWord}'.`,
  };
  return { confirmed: false, result: textAndStructured(fallbackPayload) };
}

// Helper: create a purchase order in Neon/in-memory and launch durable PurchaseOrderApprovalWorkflow
async function createAndLaunchPo(
  supplierId: string,
  items: Array<{ sku: string; quantity: number }>,
  notes: string
) {
  const { tenant, env } = getStore();
  const framedNotes = frameUntrustedText(notes, 240);
  const poId = `po_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const envelope: TenantEnvelope = {
    orgId: tenant.orgId,
    userId: tenant.userId,
    requestId: tenant.requestId,
  };

  let totalCost = 0;

  if (!hasTenantDatabase(env)) {
    const sup = testInvStore.suppliers.get(`${tenant.orgId}:${supplierId}`);
    if (!sup) throw new Error(`Supplier '${supplierId}' was not found for company '${tenant.orgId}'.`);
    const resolvedLines: Array<{ sku: string; quantity: number; unit_cost: number; name: string }> = [];
    for (const it of items) {
      const prod = testInvStore.products.get(`${tenant.orgId}:${it.sku}`);
      if (!prod) throw new Error(`SKU '${it.sku}' was not found for company '${tenant.orgId}'.`);
      if (prod.supplier_id !== supplierId) {
        throw new Error(`SKU '${it.sku}' belongs to supplier '${prod.supplier_id}', not '${supplierId}'.`);
      }
      totalCost += prod.unit_cost * it.quantity;
      resolvedLines.push({ sku: it.sku, quantity: it.quantity, unit_cost: prod.unit_cost, name: prod.name });
    }
    totalCost = Number(totalCost.toFixed(2));
    const now = new Date().toISOString();
    testInvStore.purchaseOrders.set(`${tenant.orgId}:${poId}`, {
      po_id: poId,
      org_id: tenant.orgId,
      supplier_id: supplierId,
      status: "pending_approval",
      total_cost: totalCost,
      notes: framedNotes.text,
      requested_by: tenant.userId,
      approved_by: null,
      approved_at: null,
      received_at: null,
      cancelled_by: null,
      cancelled_at: null,
      refusal_reason: null,
      workflow_step: "pending_approval",
      created_at: now,
      updated_at: now,
    });
    for (let i = 0; i < resolvedLines.length; i++) {
      const l = resolvedLines[i];
      testInvStore.poLines.push({
        line_id: `pol_${poId}_${i + 1}`,
        org_id: tenant.orgId,
        po_id: poId,
        sku: l.sku,
        product_name: l.name,
        quantity: l.quantity,
        unit_cost: l.unit_cost,
        line_total: Number((l.quantity * l.unit_cost).toFixed(2)),
      });
    }
  } else {
    await runTenantTransaction(env, tenant.orgId, "po.create", async (client) => {
      const supRes = await client.query(
        "SELECT supplier_id FROM inv_suppliers WHERE org_id = $1 AND supplier_id = $2;",
        [tenant.orgId, supplierId]
      );
      if (supRes.rows.length === 0) {
        throw new Error(`Supplier '${supplierId}' was not found for company '${tenant.orgId}'.`);
      }
      const lineDetails: Array<{ sku: string; quantity: number; unit_cost: number }> = [];
      for (const it of items) {
        const pRes = await client.query(
          "SELECT sku, supplier_id, unit_cost::float8 AS unit_cost FROM inv_products WHERE org_id = $1 AND sku = $2;",
          [tenant.orgId, it.sku]
        );
        if (pRes.rows.length === 0) {
          throw new Error(`SKU '${it.sku}' was not found for company '${tenant.orgId}'.`);
        }
        if (String(pRes.rows[0].supplier_id) !== supplierId) {
          throw new Error(`SKU '${it.sku}' belongs to supplier '${pRes.rows[0].supplier_id}', not '${supplierId}'.`);
        }
        const cost = Number(pRes.rows[0].unit_cost);
        totalCost += cost * it.quantity;
        lineDetails.push({ sku: it.sku, quantity: it.quantity, unit_cost: cost });
      }
      totalCost = Number(totalCost.toFixed(2));
      await client.query(
        `INSERT INTO inv_purchase_orders (org_id, po_id, supplier_id, status, total_cost, notes, requested_by, workflow_step)
         VALUES ($1, $2, $3, 'pending_approval', $4, $5, $6, 'pending_approval');`,
        [tenant.orgId, poId, supplierId, totalCost, framedNotes.text, tenant.userId]
      );
      for (let i = 0; i < lineDetails.length; i++) {
        const l = lineDetails[i];
        await client.query(
          `INSERT INTO inv_po_lines (org_id, line_id, po_id, sku, quantity, unit_cost)
           VALUES ($1, $2, $3, $4, $5, $6);`,
          [tenant.orgId, `pol_${poId}_${i + 1}`, poId, l.sku, l.quantity, l.unit_cost]
        );
      }
    });
  }

  // Launch durable PurchaseOrderApprovalWorkflow
  const wf = resolvePoWorkflow(env);
  await wf.create({ id: poId, params: { poId, tenant: envelope } });

  const po = await getPurchaseOrderForOrg(env, tenant.orgId, poId);
  return { po: po!, poId, totalCost };
}

// ---------------------------------------------------------------------------
// Stateless MCP Server Definition (createMcpHandler)
// ---------------------------------------------------------------------------
const handler = createMcpHandler(() => {
  const server = new McpServer(
    { name: SERVER_NAME, version: DEFAULT_SERVER_VERSION },
    {
      instructions:
        "Stockroom Inventory & Purchasing MCP App (Step 21 Capstone). Pick the right interactive widget from user intent: compose_inventory_dashboard -> InventoryDashboard (KPIs, low-stock queue, PO pipeline, supplier breakdown, cited supplier terms, live ops pulse), list_inventory -> StockTable, open_reorder_form -> ReorderForm, create_purchase_order / get_purchase_order -> PurchaseOrderCard, get_my_plan -> PlanUsage. Use search_supplier_terms to cite document & line numbers (or abstain), Durable Object draft tools for multi-turn POs, and manager approval / delivery confirmation tools for the durable PO workflow. Never ask for company or user IDs.",
    }
  );

  // Attach Skills over MCP (shared weekly-reorder-review + private per-company reorder playbook)
  attachInventorySkills(server, {
    getTenantOrgId: () => contextStorage.getStore()?.tenant.orgId,
    loadPlaybook: (orgId) => loadPlaybookForOrg(contextStorage.getStore()?.env, orgId),
  });

  // -------------------------------------------------------------------------
  // 1. Register 5 Portable React MCP Apps UI Resources (`ui://`)
  // -------------------------------------------------------------------------
  const uiResources: Array<[string, string, string, string]> = [
    ["Stockroom Stock Table", STOCK_TABLE_URI, "Interactive React inventory table with low-stock filter, warehouse bins, and one-click PO draft buttons.", STOCK_TABLE_HTML],
    ["Stockroom Reorder Form", REORDER_FORM_URI, "Interactive React purchase-order form pre-populated with company suppliers and SKUs.", REORDER_FORM_HTML],
    ["Stockroom Purchase Order Card", PO_CARD_URI, "Interactive PO approval & delivery status card backed by Cloudflare Workflows.", PO_CARD_HTML],
    ["Stockroom Inventory Dashboard", INVENTORY_DASHBOARD_URI, "Intent-driven composable Generative UI inventory KPI dashboard.", INVENTORY_DASHBOARD_HTML],
    ["Stockroom Plan & Usage", PLAN_USAGE_URI, "Read-only company billing plan and monthly usage bar (zero payment inputs).", PLAN_USAGE_HTML],
  ];

  for (const [name, uri, description, html] of uiResources) {
    server.registerResource(
      name,
      uri,
      { description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({ contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: html }] })
    );
  }

  // -------------------------------------------------------------------------
  // 2. Core Inventory & Supplier Tools
  // -------------------------------------------------------------------------
  server.registerTool(
    "list_inventory",
    {
      title: "List Inventory (StockTable Widget)",
      description:
        "Returns the signed-in company's SKU stock levels derived from the 3NF inv_stock_movements ledger, warehouse bins, suppliers, and low-stock alerts. Renders the interactive StockTable widget.",
      inputSchema: withJsonSchema(
        z.object({
          low_stock_only: z.boolean().optional().describe("Show only SKUs where on_hand <= reorder_point"),
          category: z.string().trim().max(60).optional().describe("Filter by category (e.g. Electronics, Packaging, Safety)"),
          supplier_id: z.string().trim().max(80).optional().describe("Filter by supplier_id"),
          search: z.string().trim().max(120).optional().describe("Filter by SKU, product name, or supplier name"),
          limit: z.number().int().min(1).max(100).default(50).describe("Max SKUs to return"),
        })
      ),
      annotations: { title: "List Inventory", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async (args) => {
      try {
        const { tenant, env } = getStore();
        const items = await listInventoryForOrg(env, tenant.orgId, args);
        const totalValue = Number(items.reduce((s, r) => s + r.stock_value, 0).toFixed(2));
        return textAndStructured(
          {
            orgId: tenant.orgId,
            role: tenant.role,
            can_write: tenant.role.toLowerCase() !== "viewer",
            untrusted_data_notice: UNTRUSTED_DATA_NOTICE,
            total_skus: items.length,
            low_stock_count: items.filter((i) => i.low_stock).length,
            total_inventory_value: totalValue,
            items,
          },
          STOCK_TABLE_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error listing inventory: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List Company Suppliers",
      description: "Lists active suppliers for the signed-in company with lead times, payment terms, and return policy summaries.",
      inputSchema: withJsonSchema(z.object({})),
      annotations: { title: "List Suppliers", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      try {
        const { tenant, env } = getStore();
        const suppliers = await listSuppliersForOrg(env, tenant.orgId);
        return textAndStructured({ orgId: tenant.orgId, count: suppliers.length, suppliers });
      } catch (err) {
        return { content: [{ type: "text", text: `Error listing suppliers: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "add_supplier",
    {
      title: "Add Supplier (Manager/Admin Only)",
      description: "Adds a new supplier record for the signed-in company.",
      inputSchema: withJsonSchema(
        z.object({
          name: z.string().trim().min(2).max(120),
          contact_email: z.string().email().max(120),
          lead_time_days: z.number().int().min(1).max(120).default(7),
          payment_terms: z.string().trim().min(2).max(60).default("Net 30"),
          return_policy_summary: z.string().trim().min(4).max(240),
        })
      ),
      annotations: { title: "Add Supplier", readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const { tenant, env } = getStore();
        const supplier = await addSupplierForOrg(env, tenant.orgId, args);
        return textAndStructured({ orgId: tenant.orgId, supplier });
      } catch (err) {
        return { content: [{ type: "text", text: `Error adding supplier: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record Stock Movement",
      description:
        "Records a receipt, sale, cycle-count adjustment, or damage write-off in the 3NF inv_stock_movements ledger. Large negative write-offs (25+ units) require sealed CONFIRM_WRITEOFF confirmation. Emits a stock.low event in the same SQL transaction if on_hand drops to or below reorder_point.",
      inputSchema: withJsonSchema(
        z.object({
          sku: z.string().trim().min(2).max(60),
          movement_type: z.enum(["receipt", "sale", "adjustment", "damage"]),
          quantity_delta: z.number().int().refine((n) => n !== 0, "quantity_delta must be non-zero"),
          reason: z.string().trim().min(2).max(200),
          confirmation_token: z.string().trim().max(1200).optional(),
          confirm_text: z.string().trim().max(40).optional(),
        })
      ),
      annotations: { title: "Record Stock Movement", readOnlyHint: false, destructiveHint: false },
    },
    async ({ sku, movement_type, quantity_delta, reason, confirmation_token, confirm_text }, ctx) => {
      try {
        const { tenant, env } = getStore();
        if (quantity_delta <= -WRITEOFF_CONFIRM_THRESHOLD) {
          const check = await requireSealedConfirmation({
            tool: "record_stock_movement",
            args: { sku, movement_type, quantity_delta, reason },
            confirmWord: "CONFIRM_WRITEOFF",
            summary: `Writing off ${Math.abs(quantity_delta)} units of ${sku} (${movement_type}: ${reason}).`,
            confirmationToken: confirmation_token,
            confirmText: confirm_text,
            ctx,
          });
          if (!check.confirmed) return check.result;
        }

        const movId = `mov_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const cleanReason = frameUntrustedText(reason, 200).text;
        const envelope: TenantEnvelope = { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
        let newOnHand = 0;
        let reorderPoint = 0;
        const emittedEvents: InventoryEventQueueMessage[] = [];

        if (!hasTenantDatabase(env)) {
          const prod = testInvStore.products.get(`${tenant.orgId}:${sku}`);
          if (!prod) {
            return { content: [{ type: "text", text: `SKU '${sku}' not found for company '${tenant.orgId}'.` }], isError: true };
          }
          testInvStore.movements.push({
            movement_id: movId,
            org_id: tenant.orgId,
            sku,
            movement_type: movement_type as MovementType,
            quantity_delta,
            reason: cleanReason,
            reference_id: null,
            created_by: tenant.userId,
            created_at: new Date().toISOString(),
          });
          newOnHand = testInvStore.movements
            .filter((m) => m.org_id === tenant.orgId && m.sku === sku)
            .reduce((s, m) => s + m.quantity_delta, 0);
          reorderPoint = prod.reorder_point;
          if (newOnHand <= reorderPoint) {
            const evt = buildInventoryEvent(envelope, "stock.low", `stock_low:${sku}:${movId}`, {
              sku,
              product_name: prod.name,
              on_hand: newOnHand,
              reorder_point: reorderPoint,
              suggested_reorder_qty: prod.reorder_qty,
            });
            await insertOutboxEventInTx(null, evt);
            emittedEvents.push(evt);
          }
        } else {
          await runTenantTransaction(env, tenant.orgId, "inventory.record_movement", async (client) => {
            const pRes = await client.query(
              "SELECT name, reorder_point, reorder_qty FROM inv_products WHERE org_id = $1 AND sku = $2;",
              [tenant.orgId, sku]
            );
            if (pRes.rows.length === 0) {
              throw new Error(`SKU '${sku}' not found for company '${tenant.orgId}'.`);
            }
            await client.query(
              `INSERT INTO inv_stock_movements (org_id, movement_id, sku, movement_type, quantity_delta, reason, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7);`,
              [tenant.orgId, movId, sku, movement_type, quantity_delta, cleanReason, tenant.userId]
            );
            const sumRes = await client.query(
              "SELECT COALESCE(SUM(quantity_delta), 0)::int AS on_hand FROM inv_stock_movements WHERE org_id = $1 AND sku = $2;",
              [tenant.orgId, sku]
            );
            newOnHand = Number(sumRes.rows[0].on_hand);
            reorderPoint = Number(pRes.rows[0].reorder_point);
            if (newOnHand <= reorderPoint) {
              const evt = buildInventoryEvent(envelope, "stock.low", `stock_low:${sku}:${movId}`, {
                sku,
                product_name: String(pRes.rows[0].name),
                on_hand: newOnHand,
                reorder_point: reorderPoint,
                suggested_reorder_qty: Number(pRes.rows[0].reorder_qty),
              });
              if (await insertOutboxEventInTx(client, evt)) {
                emittedEvents.push(evt);
              }
            }
          });
        }

        await publishEventsToQueue(env, emittedEvents);

        return textAndStructured({
          orgId: tenant.orgId,
          movement_id: movId,
          sku,
          movement_type,
          quantity_delta,
          new_on_hand: newOnHand,
          reorder_point: reorderPoint,
          low_stock_alert: newOnHand <= reorderPoint,
          events_emitted: emittedEvents.map((e) => e.event_type),
        });
      } catch (err) {
        return { content: [{ type: "text", text: `Error recording stock movement: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // 3. Purchase Order & Durable Approval Workflow Tools
  // -------------------------------------------------------------------------
  server.registerTool(
    "open_reorder_form",
    {
      title: "Open Reorder Form (ReorderForm Widget)",
      description: "Opens the interactive ReorderForm widget pre-populated with the signed-in company's active suppliers and SKUs.",
      inputSchema: withJsonSchema(
        z.object({
          suggested_sku: z.string().trim().max(60).optional().describe("Optional SKU to pre-select in the form"),
        })
      ),
      annotations: { title: "Open Reorder Form", readOnlyHint: true, destructiveHint: false },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async ({ suggested_sku }) => {
      try {
        const { tenant, env } = getStore();
        const [suppliers, products] = await Promise.all([
          listSuppliersForOrg(env, tenant.orgId),
          listInventoryForOrg(env, tenant.orgId, { limit: 100 }),
        ]);
        return textAndStructured(
          {
            orgId: tenant.orgId,
            can_write: tenant.role.toLowerCase() !== "viewer",
            suggested_sku,
            suppliers: suppliers.map((s) => ({
              supplier_id: s.supplier_id,
              name: s.name,
              lead_time_days: s.lead_time_days,
              payment_terms: s.payment_terms,
            })),
            products: products.map((p) => ({
              sku: p.sku,
              supplier_id: p.supplier_id,
              name: p.name,
              unit_cost: p.unit_cost,
              on_hand: p.on_hand,
              reorder_point: p.reorder_point,
              reorder_qty: p.reorder_qty,
            })),
          },
          REORDER_FORM_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error loading reorder form: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create Purchase Order (PurchaseOrderCard Widget)",
      description:
        "Creates a normalized purchase order for the signed-in company and launches the durable PurchaseOrderApprovalWorkflow (starts in pending_approval awaiting manager sign-off). Renders the PurchaseOrderCard widget.",
      inputSchema: withJsonSchema(
        z.object({
          supplier_id: z.string().trim().min(2).max(80),
          items: z
            .array(
              z.object({
                sku: z.string().trim().min(2).max(60),
                quantity: z.number().int().min(1).max(10000),
              })
            )
            .min(1)
            .max(25),
          notes: z.string().trim().max(240).default(""),
        })
      ),
      annotations: { title: "Create Purchase Order", readOnlyHint: false, destructiveHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ supplier_id, items, notes }) => {
      try {
        const { tenant } = getStore();
        const { po } = await createAndLaunchPo(supplier_id, items, notes);
        return textAndStructured(
          {
            orgId: tenant.orgId,
            role: tenant.role,
            can_approve: isManagerRole(tenant.role),
            can_receive: tenant.role.toLowerCase() !== "viewer",
            untrusted_data_notice: UNTRUSTED_DATA_NOTICE,
            po,
          },
          PO_CARD_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error creating purchase order: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_purchase_order",
    {
      title: "Get Purchase Order Status (PurchaseOrderCard Widget)",
      description: "Fetches a single purchase order's line items, approval status, and delivery stage for the signed-in company.",
      inputSchema: withJsonSchema(z.object({ po_id: z.string().trim().min(2).max(80) })),
      annotations: { title: "Get Purchase Order", readOnlyHint: true, destructiveHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ po_id }) => {
      try {
        const { tenant, env } = getStore();
        const po = await getPurchaseOrderForOrg(env, tenant.orgId, po_id);
        if (!po) {
          return { content: [{ type: "text", text: `Purchase order '${po_id}' was not found for company '${tenant.orgId}'.` }], isError: true };
        }
        return textAndStructured(
          {
            orgId: tenant.orgId,
            role: tenant.role,
            can_approve: isManagerRole(tenant.role),
            can_receive: tenant.role.toLowerCase() !== "viewer",
            po,
          },
          PO_CARD_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error fetching PO: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List Purchase Orders",
      description: "Lists purchase orders for the signed-in company, optionally filtered by status.",
      inputSchema: withJsonSchema(
        z.object({
          status: z.enum(["draft", "pending_approval", "approved", "sent", "received", "cancelled", "refused"]).optional(),
          limit: z.number().int().min(1).max(50).default(20),
        })
      ),
      annotations: { title: "List Purchase Orders", readOnlyHint: true, destructiveHint: false },
    },
    async ({ status, limit }) => {
      try {
        const { tenant, env } = getStore();
        const orders = await listPurchaseOrdersForOrg(env, tenant.orgId, status as PoStatus | undefined, limit);
        return textAndStructured({ orgId: tenant.orgId, count: orders.length, purchase_orders: orders });
      } catch (err) {
        return { content: [{ type: "text", text: `Error listing POs: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve or Reject Purchase Order (Manager/Admin Only)",
      description:
        "Manager/admin only. Sends the approval decision event into the durable PurchaseOrderApprovalWorkflow, which re-verifies live D1 role & active billing before marking the PO sent and emitting po.approved.",
      inputSchema: withJsonSchema(
        z.object({
          po_id: z.string().trim().min(2).max(80),
          decision: z.enum(["approve", "reject"]).default("approve"),
          note: z.string().trim().max(200).optional(),
        })
      ),
      annotations: { title: "Approve Purchase Order", readOnlyHint: false, destructiveHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ po_id, decision, note }) => {
      try {
        const { tenant, env } = getStore();
        const po = await getPurchaseOrderForOrg(env, tenant.orgId, po_id);
        if (!po) {
          return { content: [{ type: "text", text: `Purchase order '${po_id}' was not found for company '${tenant.orgId}'.` }], isError: true };
        }
        if (po.status !== "pending_approval") {
          return { content: [{ type: "text", text: `PO '${po_id}' is in status '${po.status}' and cannot be approved.` }], isError: true };
        }

        const wf = resolvePoWorkflow(env);
        let signaledWorkflow = false;
        try {
          const handle = await wf.get(po_id);
          await handle.sendEvent({
            type: PO_APPROVAL_EVENT_TYPE,
            payload: { orgId: tenant.orgId, approverUserId: tenant.userId, decision, note },
          });
          signaledWorkflow = true;
        } catch {
          // Seeded POs created before a Workflow instance existed fall back cleanly to direct transition
        }

        if (!signaledWorkflow) {
          const nextStatus: PoStatus = decision === "approve" ? "sent" : "cancelled";
          if (!hasTenantDatabase(env)) {
            const rec = testInvStore.purchaseOrders.get(`${tenant.orgId}:${po_id}`);
            if (rec) {
              rec.status = nextStatus;
              rec.workflow_step = decision === "approve" ? "awaiting_delivery" : "rejected";
              rec.approved_by = decision === "approve" ? tenant.userId : null;
              rec.approved_at = decision === "approve" ? new Date().toISOString() : null;
            }
          } else {
            await runTenantTransaction(env, tenant.orgId, "po.direct_approve", async (client) => {
              await client.query(
                `UPDATE inv_purchase_orders
                 SET status = $3, workflow_step = $4, approved_by = $5, approved_at = NOW(), updated_at = NOW()
                 WHERE org_id = $1 AND po_id = $2;`,
                [tenant.orgId, po_id, nextStatus, decision === "approve" ? "awaiting_delivery" : "rejected", decision === "approve" ? tenant.userId : null]
              );
              if (decision === "approve") {
                const evt = buildInventoryEvent(
                  { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId },
                  "po.approved",
                  `po_approved:${po_id}`,
                  { po_id, approved_by: tenant.userId, note: note || "Approved" }
                );
                await insertOutboxEventInTx(client, evt);
              }
            });
          }
        }

        const updated = (await getPurchaseOrderForOrg(env, tenant.orgId, po_id)) ?? po;
        return textAndStructured(
          {
            orgId: tenant.orgId,
            role: tenant.role,
            can_approve: isManagerRole(tenant.role),
            can_receive: true,
            signaled_workflow: signaledWorkflow,
            po: updated,
          },
          PO_CARD_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error approving PO: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "confirm_po_delivery",
    {
      title: "Confirm Purchase Order Delivery",
      description:
        "Warehouse dock receipt confirmation. Sends the po.delivery event into the durable PurchaseOrderApprovalWorkflow to record normalized receipt rows in inv_stock_movements and emit delivery.received.",
      inputSchema: withJsonSchema(
        z.object({
          po_id: z.string().trim().min(2).max(80),
          packing_slip_ref: z.string().trim().max(80).optional(),
        })
      ),
      annotations: { title: "Confirm PO Delivery", readOnlyHint: false, destructiveHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ po_id, packing_slip_ref }) => {
      try {
        const { tenant, env } = getStore();
        const po = await getPurchaseOrderForOrg(env, tenant.orgId, po_id);
        if (!po) {
          return { content: [{ type: "text", text: `Purchase order '${po_id}' was not found for company '${tenant.orgId}'.` }], isError: true };
        }
        if (po.status !== "sent") {
          return { content: [{ type: "text", text: `PO '${po_id}' must be in 'sent' status before recording delivery (current: '${po.status}').` }], isError: true };
        }

        const wf = resolvePoWorkflow(env);
        let signaledWorkflow = false;
        try {
          const handle = await wf.get(po_id);
          await handle.sendEvent({
            type: PO_DELIVERY_EVENT_TYPE,
            payload: { orgId: tenant.orgId, receiverUserId: tenant.userId, packingSlipRef: packing_slip_ref },
          });
          signaledWorkflow = true;
        } catch {
          // Direct fallback for seeded POs without a running Workflow instance
          if (!hasTenantDatabase(env)) {
            for (const line of po.lines) {
              testInvStore.movements.push({
                movement_id: `mov_rcpt_${po_id}_${line.sku}`,
                org_id: tenant.orgId,
                sku: line.sku,
                movement_type: "receipt",
                quantity_delta: line.quantity,
                reason: `PO ${po_id} received`,
                reference_id: po_id,
                created_by: tenant.userId,
                created_at: new Date().toISOString(),
              });
            }
            const rec = testInvStore.purchaseOrders.get(`${tenant.orgId}:${po_id}`);
            if (rec) {
              rec.status = "received";
              rec.workflow_step = "received";
              rec.received_at = new Date().toISOString();
            }
          } else {
            await runTenantTransaction(env, tenant.orgId, "po.direct_delivery", async (client) => {
              for (const line of po.lines) {
                await client.query(
                  `INSERT INTO inv_stock_movements (org_id, movement_id, sku, movement_type, quantity_delta, reason, reference_id, created_by)
                   VALUES ($1, $2, $3, 'receipt', $4, $5, $6, $7) ON CONFLICT DO NOTHING;`,
                  [tenant.orgId, `mov_rcpt_${po_id}_${line.sku}`, line.sku, line.quantity, `PO ${po_id} delivery received`, po_id, tenant.userId]
                );
              }
              await client.query(
                "UPDATE inv_purchase_orders SET status = 'received', workflow_step = 'received', received_at = NOW(), updated_at = NOW() WHERE org_id = $1 AND po_id = $2;",
                [tenant.orgId, po_id]
              );
            });
          }
        }

        const updated = (await getPurchaseOrderForOrg(env, tenant.orgId, po_id)) ?? po;
        return textAndStructured(
          {
            orgId: tenant.orgId,
            role: tenant.role,
            can_approve: isManagerRole(tenant.role),
            can_receive: true,
            signaled_workflow: signaledWorkflow,
            po: updated,
          },
          PO_CARD_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error confirming PO delivery: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel Purchase Order (Destructive, Manager/Admin Only)",
      description:
        "Destructive manager/admin tool. Cancels an open purchase order and terminates its approval Workflow. Requires HMAC-sealed CONFIRM_CANCEL_PO confirmation first.",
      inputSchema: withJsonSchema(
        z.object({
          po_id: z.string().trim().min(2).max(80),
          reason: z.string().trim().min(3).max(200),
          confirmation_token: z.string().trim().max(1200).optional(),
          confirm_text: z.string().trim().max(40).optional(),
        })
      ),
      annotations: { title: "Cancel Purchase Order", readOnlyHint: false, destructiveHint: true },
    },
    async ({ po_id, reason, confirmation_token, confirm_text }, ctx) => {
      try {
        const { tenant, env } = getStore();
        const po = await getPurchaseOrderForOrg(env, tenant.orgId, po_id);
        if (!po) {
          return { content: [{ type: "text", text: `Purchase order '${po_id}' was not found for company '${tenant.orgId}'.` }], isError: true };
        }
        if (po.status === "received" || po.status === "cancelled") {
          return { content: [{ type: "text", text: `PO '${po_id}' is already '${po.status}' and cannot be cancelled.` }], isError: true };
        }

        const confirm = await requireSealedConfirmation({
          tool: "cancel_purchase_order",
          args: { po_id, reason },
          confirmWord: "CONFIRM_CANCEL_PO",
          summary: `Irreversibly cancel PO '${po_id}' ($${po.total_cost.toFixed(2)} with ${po.supplier_name}).`,
          confirmationToken: confirmation_token,
          confirmText: confirm_text,
          ctx,
        });
        if (!confirm.confirmed) return confirm.result;

        try {
          const handle = await resolvePoWorkflow(env).get(po_id);
          await handle.terminate();
        } catch {
          // Workflow may not exist for seeded PO
        }

        const cleanReason = frameUntrustedText(reason, 200).text;
        if (!hasTenantDatabase(env)) {
          const rec = testInvStore.purchaseOrders.get(`${tenant.orgId}:${po_id}`);
          if (rec) {
            rec.status = "cancelled";
            rec.workflow_step = "cancelled";
            rec.cancelled_by = tenant.userId;
            rec.cancelled_at = new Date().toISOString();
            rec.refusal_reason = cleanReason;
          }
        } else {
          await runTenantTransaction(env, tenant.orgId, "po.cancel", async (client) => {
            await client.query(
              `UPDATE inv_purchase_orders
               SET status = 'cancelled', workflow_step = 'cancelled', cancelled_by = $3, cancelled_at = NOW(), refusal_reason = $4, updated_at = NOW()
               WHERE org_id = $1 AND po_id = $2;`,
              [tenant.orgId, po_id, tenant.userId, cleanReason]
            );
          });
        }

        return textAndStructured({ orgId: tenant.orgId, po_id, status: "cancelled", cancelled_by: tenant.userId, reason: cleanReason });
      } catch (err) {
        return { content: [{ type: "text", text: `Error cancelling PO: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // 4. Generative UI Composable Inventory Dashboard
  // -------------------------------------------------------------------------
  server.registerTool(
    "compose_inventory_dashboard",
    {
      title: "Compose Inventory KPI Dashboard (InventoryDashboard Widget)",
      description:
        "Intent-driven Generative UI dashboard for Stockroom Inventory. Chooses approved React panels (KPIs, low-stock reorder queue, PO pipeline, supplier value breakdown, grounded supplier terms, and live ops pulse) from the caller's business intent.",
      inputSchema: withJsonSchema(
        z.object({
          intent: z
            .enum(["stock_overview", "low_stock_alert", "po_pipeline", "supplier_review", "policy_and_stock_audit"])
            .default("stock_overview"),
          panels: z
            .array(z.enum(["kpi", "low_stock", "po_pipeline", "supplier_breakdown", "insights", "events_pulse"]))
            .max(6)
            .optional(),
          policy_query: z.string().trim().max(160).optional().describe("Optional supplier-terms or return-policy question to ground the Insights panel"),
        })
      ),
      annotations: { title: "Compose Inventory Dashboard", readOnlyHint: true, destructiveHint: false },
      _meta: { ui: { resourceUri: INVENTORY_DASHBOARD_URI } },
    },
    async ({ intent, panels, policy_query }) => {
      try {
        const { tenant, env } = getStore();
        const activeIntent = (intent ?? "stock_overview") as DashboardIntent;
        const activePanels: DashboardPanelId[] =
          panels && panels.length > 0 ? (panels as DashboardPanelId[]) : defaultPanelsForInventoryIntent(activeIntent);

        const [items, suppliers, pos, events, draft] = await Promise.all([
          listInventoryForOrg(env, tenant.orgId, { limit: 100 }),
          listSuppliersForOrg(env, tenant.orgId),
          listPurchaseOrdersForOrg(env, tenant.orgId, undefined, 25),
          listEventsForOrg(env, tenant.orgId, undefined, 10),
          callGetPoDraft(getUserStateStub(resolveUserStateNamespace(env), tenant.orgId, tenant.userId)),
        ]);

        const lowStock = items.filter((i) => i.low_stock);
        const openPos = pos.filter((p) => p.status === "pending_approval" || p.status === "sent");
        const supplierBreakdown = suppliers.map((s) => {
          const sItems = items.filter((i) => i.supplier_id === s.supplier_id);
          return {
            supplier_name: s.name,
            sku_count: sItems.length,
            inventory_value: Number(sItems.reduce((acc, it) => acc + it.stock_value, 0).toFixed(2)),
            lead_time_days: s.lead_time_days,
          };
        });

        let insights: Array<{ citation: string; excerpt: string; score: number }> = [];
        if (activePanels.includes("insights")) {
          const retrieval = await searchSupplierTermsForOrg(
            env,
            tenant.orgId,
            policy_query || "return policy damaged warranty lead time",
            3
          );
          insights = retrieval.citations.map((c) => ({ citation: c.citation, excerpt: c.excerpt, score: c.score }));
        }

        return textAndStructured(
          {
            orgId: tenant.orgId,
            role: tenant.role,
            can_write: tenant.role.toLowerCase() !== "viewer",
            intent: activeIntent,
            panels: activePanels,
            kpis: {
              total_skus: items.length,
              low_stock_skus: lowStock.length,
              total_inventory_value: Number(items.reduce((s, r) => s + r.stock_value, 0).toFixed(2)),
              open_po_count: openPos.length,
              open_po_value: Number(openPos.reduce((s, p) => s + p.total_cost, 0).toFixed(2)),
              active_suppliers: suppliers.length,
            },
            low_stock_items: lowStock.map((i) => ({
              sku: i.sku,
              name: i.name,
              on_hand: i.on_hand,
              reorder_point: i.reorder_point,
              reorder_qty: i.reorder_qty,
              supplier_name: i.supplier_name,
            })),
            po_pipeline: pos.slice(0, 10).map((p) => ({
              po_id: p.po_id,
              supplier_name: p.supplier_name,
              status: p.status,
              total_cost: p.total_cost,
            })),
            supplier_breakdown: supplierBreakdown,
            insights,
            recent_events: events.slice(0, 5).map((e) => ({
              event_type: e.event_type,
              created_at: e.created_at,
              delivery_status: e.delivery_status,
            })),
            draft_item_count: draft.items.length,
          },
          INVENTORY_DASHBOARD_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error composing dashboard: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // 5. Semantic Search Tools (Supplier Terms, Return Rules & Catalog)
  // -------------------------------------------------------------------------
  server.registerTool(
    "search_supplier_terms",
    {
      title: "Search Supplier Terms & Return Rules",
      description:
        "Searches the signed-in company's supplier agreements, return rules, and receiving SOPs by meaning. Always cites document title and line numbers or explicitly abstains below threshold.",
      inputSchema: withJsonSchema(
        z.object({
          query: z.string().trim().min(2).max(200),
          top_k: z.number().int().min(1).max(5).default(3),
        })
      ),
      annotations: { title: "Search Supplier Terms", readOnlyHint: true, destructiveHint: false },
    },
    async ({ query, top_k }) => {
      try {
        const { tenant, env } = getStore();
        const res = await searchSupplierTermsForOrg(env, tenant.orgId, query, top_k);
        return textAndStructured({ orgId: tenant.orgId, ...res });
      } catch (err) {
        return { content: [{ type: "text", text: `Error searching supplier terms: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "find_inventory_items",
    {
      title: "Find Inventory Items by Meaning",
      description: "Semantic + attribute search over the signed-in company's product catalog (supports natural-language descriptions and optional max_unit_cost filter).",
      inputSchema: withJsonSchema(
        z.object({
          query: z.string().trim().min(2).max(160),
          max_unit_cost: z.number().positive().optional(),
        })
      ),
      annotations: { title: "Find Inventory Items", readOnlyHint: true, destructiveHint: false },
    },
    async ({ query, max_unit_cost }) => {
      try {
        const { tenant, env } = getStore();
        const items = await listInventoryForOrg(env, tenant.orgId, { limit: 100 });
        const matches = items
          .filter((i) => (max_unit_cost === undefined ? true : i.unit_cost <= max_unit_cost))
          .map((i) => ({
            ...i,
            score: semanticScore(query, `${i.sku} ${i.name} ${i.category} ${i.supplier_name} ${i.notes}`),
          }))
          .filter((m) => m.score >= 0.25)
          .sort((a, b) => b.score - a.score)
          .slice(0, 8);
        return textAndStructured({
          orgId: tenant.orgId,
          query,
          abstained: matches.length === 0,
          matches,
        });
      } catch (err) {
        return { content: [{ type: "text", text: `Error finding items: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "add_supplier_policy_doc",
    {
      title: "Add Supplier Policy Document (Manager/Admin Only)",
      description: "Adds a searchable supplier terms, return rule, or product spec passage for the signed-in company.",
      inputSchema: withJsonSchema(
        z.object({
          doc_title: z.string().trim().min(3).max(120),
          doc_type: z.enum(["supplier_terms", "return_rule", "product_spec"]).default("supplier_terms"),
          line_start: z.number().int().min(1).default(1),
          line_end: z.number().int().min(1).default(10),
          content: z.string().trim().min(10).max(800),
        })
      ),
      annotations: { title: "Add Supplier Policy Doc", readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      try {
        const { tenant, env } = getStore();
        const passage = await addKnowledgePassageForOrg(env, tenant.orgId, args);
        return textAndStructured({ orgId: tenant.orgId, passage });
      } catch (err) {
        return { content: [{ type: "text", text: `Error adding policy doc: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // 6. Durable Object Multi-Turn PO Draft Tools (`org:<orgId>:user:<userId>`)
  // -------------------------------------------------------------------------
  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add SKU to PO Draft",
      description: "Adds a SKU and quantity to the signed-in user's strongly-consistent Durable Object purchase-order draft.",
      inputSchema: withJsonSchema(
        z.object({
          sku: z.string().trim().min(2).max(60),
          quantity: z.number().int().min(1).max(10000),
          notes: z.string().trim().max(200).optional(),
        })
      ),
      annotations: { title: "Add to PO Draft", readOnlyHint: false, destructiveHint: false },
    },
    async ({ sku, quantity, notes }) => {
      try {
        const { tenant, env } = getStore();
        const items = await listInventoryForOrg(env, tenant.orgId, { limit: 100 });
        const prod = items.find((i) => i.sku === sku);
        if (!prod) {
          return { content: [{ type: "text", text: `SKU '${sku}' not found for company '${tenant.orgId}'.` }], isError: true };
        }
        const stub = getUserStateStub(resolveUserStateNamespace(env), tenant.orgId, tenant.userId);
        const res = await callAddToPoDraft(stub, {
          supplier_id: prod.supplier_id,
          supplier_name: prod.supplier_name,
          item: { sku: prod.sku, product_name: prod.name, quantity, unit_cost: prod.unit_cost },
          notes,
        });
        if (!res.ok) return { content: [{ type: "text", text: res.error }], isError: true };
        return textAndStructured({ orgId: tenant.orgId, userId: tenant.userId, draft: res.draft });
      } catch (err) {
        return { content: [{ type: "text", text: `Error updating PO draft: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "View PO Draft",
      description: "Reads the signed-in user's current Durable Object purchase-order draft.",
      inputSchema: withJsonSchema(z.object({})),
      annotations: { title: "View PO Draft", readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const { tenant, env } = getStore();
      const stub = getUserStateStub(resolveUserStateNamespace(env), tenant.orgId, tenant.userId);
      const draft = await callGetPoDraft(stub);
      const estTotal = Number(draft.items.reduce((s, i) => s + i.quantity * i.unit_cost, 0).toFixed(2));
      return textAndStructured({ orgId: tenant.orgId, userId: tenant.userId, estimated_total: estTotal, draft });
    }
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit PO Draft for Approval",
      description: "Converts the signed-in user's Durable Object PO draft into a persisted Neon purchase order, launches the approval Workflow, and clears the draft.",
      inputSchema: withJsonSchema(z.object({ notes: z.string().trim().max(240).optional() })),
      annotations: { title: "Submit PO Draft", readOnlyHint: false, destructiveHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ notes }) => {
      try {
        const { tenant, env } = getStore();
        const stub = getUserStateStub(resolveUserStateNamespace(env), tenant.orgId, tenant.userId);
        const draft = await callGetPoDraft(stub);
        if (!draft.supplier_id || draft.items.length === 0) {
          return { content: [{ type: "text", text: "Your PO draft is empty. Call add_to_po_draft first." }], isError: true };
        }
        const { po } = await createAndLaunchPo(
          draft.supplier_id,
          draft.items.map((i) => ({ sku: i.sku, quantity: i.quantity })),
          notes ?? draft.notes
        );
        await callClearPoDraft(stub);
        return textAndStructured(
          {
            orgId: tenant.orgId,
            role: tenant.role,
            can_approve: isManagerRole(tenant.role),
            can_receive: true,
            po,
          },
          PO_CARD_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error submitting PO draft: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear PO Draft",
      description: "Clears all items from the signed-in user's Durable Object PO draft.",
      inputSchema: withJsonSchema(z.object({})),
      annotations: { title: "Clear PO Draft", readOnlyHint: false, destructiveHint: false },
    },
    async () => {
      const { tenant, env } = getStore();
      const stub = getUserStateStub(resolveUserStateNamespace(env), tenant.orgId, tenant.userId);
      const draft = await callClearPoDraft(stub);
      return textAndStructured({ orgId: tenant.orgId, cleared: true, draft });
    }
  );

  // -------------------------------------------------------------------------
  // 7. Queues Bulk CSV Stock Import Tools
  // -------------------------------------------------------------------------
  server.registerTool(
    "bulk_import_stock_csv",
    {
      title: "Bulk Import Stock Count / Price List CSV",
      description:
        "Queues a bulk CSV stock adjustment & supplier cost update (`sku,quantity_delta,unit_cost,reason`) onto Cloudflare Queues (`learn-mcp-step-21-stock-imports`). Enforces the company's plan row cap and re-verifies authority at consume time.",
      inputSchema: withJsonSchema(
        z.object({
          csv: z.string().trim().min(5).max(50000).describe("CSV with columns: sku,quantity_delta,unit_cost,reason"),
        })
      ),
      annotations: { title: "Bulk Import Stock CSV", readOnlyHint: false, destructiveHint: false },
    },
    async ({ csv }) => {
      try {
        const { tenant, env } = getStore();
        const rows = parseStockCsv(csv);
        if (rows.length === 0) {
          return { content: [{ type: "text", text: "CSV contained no data rows." }], isError: true };
        }
        const sub = await getCompanySubscription(env, tenant.orgId);
        if (rows.length > sub.plan.max_import_rows) {
          return {
            content: [
              {
                type: "text",
                text: `CSV has ${rows.length} rows, exceeding your ${sub.plan.name} plan cap (${sub.plan.max_import_rows} rows). Upgrade your plan via upgrade_plan.`,
              },
            ],
            isError: true,
          };
        }

        const importId = `imp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const envelope: TenantEnvelope = { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
        await createStockImportJob(env, envelope, importId, rows.length);

        const queueMsg: StockImportQueueMessage = { importId, tenant: envelope, rows };
        if (env?.STOCK_IMPORTS_QUEUE) {
          await env.STOCK_IMPORTS_QUEUE.send(queueMsg);
        }

        return textAndStructured({
          orgId: tenant.orgId,
          import_id: importId,
          status: "queued",
          total_rows: rows.length,
          queue: STOCK_IMPORTS_QUEUE_NAME,
        });
      } catch (err) {
        return { content: [{ type: "text", text: `Error queuing stock import: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "get_stock_import_status",
    {
      title: "Get Stock Import Job Status",
      description: "Checks progress and any failed rows for a bulk stock CSV import job belonging to the signed-in company.",
      inputSchema: withJsonSchema(z.object({ import_id: z.string().trim().min(2).max(80) })),
      annotations: { title: "Get Stock Import Status", readOnlyHint: true, destructiveHint: false },
    },
    async ({ import_id }) => {
      const { tenant, env } = getStore();
      const job = await getStockImportJob(env, tenant.orgId, import_id);
      if (!job) {
        return { content: [{ type: "text", text: `Import job '${import_id}' not found for company '${tenant.orgId}'.` }], isError: true };
      }
      return textAndStructured({ orgId: tenant.orgId, job });
    }
  );

  // -------------------------------------------------------------------------
  // 8. Events, Per-Company Playbook & Audit Tools
  // -------------------------------------------------------------------------
  server.registerTool(
    "list_inventory_events",
    {
      title: "List Recent Inventory Events",
      description: "Plain polling fallback for MCP Events. Lists recent stock.low, po.approved, and delivery.received events for the signed-in company.",
      inputSchema: withJsonSchema(
        z.object({
          event_type: z.enum(["stock.low", "po.approved", "delivery.received"]).optional(),
          limit: z.number().int().min(1).max(50).default(20),
        })
      ),
      annotations: { title: "List Inventory Events", readOnlyHint: true, destructiveHint: false },
    },
    async ({ event_type, limit }) => {
      const { tenant, env } = getStore();
      const events = await listEventsForOrg(env, tenant.orgId, event_type as InventoryEventType | undefined, limit);
      return textAndStructured({ orgId: tenant.orgId, count: events.length, events });
    }
  );

  server.registerTool(
    "configure_inventory_webhook",
    {
      title: "Configure Inventory Event Webhook (Manager/Admin Only)",
      description: "Configures an HTTPS webhook URL (SSRF-guarded) to receive stock.low, po.approved, and delivery.received events for the signed-in company.",
      inputSchema: withJsonSchema(
        z.object({
          webhook_url: z.string().trim().max(300).nullable(),
          enabled_types: z.array(z.enum(["stock.low", "po.approved", "delivery.received"])).optional(),
        })
      ),
      annotations: { title: "Configure Inventory Webhook", readOnlyHint: false, destructiveHint: false },
    },
    async ({ webhook_url, enabled_types }) => {
      const { tenant, env } = getStore();
      if (webhook_url) {
        const valid = validateWebhookUrl(webhook_url);
        if (!valid.ok) {
          return { content: [{ type: "text", text: `Rejected webhook URL: ${valid.reason}` }], isError: true };
        }
      }
      const stub = getCompanyEventsStub(resolveUserStateNamespace(env), tenant.orgId);
      const config = await callSetCompanyWebhookConfig(stub, { webhook_url, enabled_types });
      return textAndStructured({ orgId: tenant.orgId, config });
    }
  );

  server.registerTool(
    "get_reorder_playbook",
    {
      title: "Get Company Reorder Playbook",
      description: "Plain-tool fallback for Skills over MCP. Returns the signed-in company's private reorder rules, safety-stock days, and PO approval thresholds.",
      inputSchema: withJsonSchema(z.object({})),
      annotations: { title: "Get Reorder Playbook", readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const { tenant, env } = getStore();
      const playbook = await loadPlaybookForOrg(env, tenant.orgId);
      return textAndStructured({ orgId: tenant.orgId, skill_uri: companyPlaybookUri(tenant.orgId), cacheScope: "private", playbook });
    }
  );

  server.registerTool(
    "update_reorder_playbook",
    {
      title: "Update Company Reorder Playbook (Manager/Admin Only)",
      description: "Updates the signed-in company's private reorder rules and approval threshold.",
      inputSchema: withJsonSchema(
        z.object({
          auto_approve_limit_usd: z.number().min(0).max(100000),
          safety_stock_days: z.number().int().min(1).max(180),
          preferred_order_day: z.string().trim().min(3).max(20),
          reorder_rules: z.string().trim().min(5).max(400),
          approver_escalation: z.string().trim().min(5).max(300),
        })
      ),
      annotations: { title: "Update Reorder Playbook", readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      const { tenant, env } = getStore();
      const playbook = await savePlaybookForOrg(env, tenant.orgId, tenant.userId, args);
      return textAndStructured({ orgId: tenant.orgId, playbook });
    }
  );

  server.registerTool(
    "list_audit_logs",
    {
      title: "List Security Audit Logs (Manager/Admin Only)",
      description: "Lists recent security and billing audit events for the signed-in company.",
      inputSchema: withJsonSchema(
        z.object({
          limit: z.number().int().min(1).max(100).default(25),
        })
      ),
      annotations: { title: "List Audit Logs", readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit }) => {
      const { tenant, env } = getStore();
      const logs = await listAuditLogsForOrg(env, tenant.orgId, limit);
      return textAndStructured({ orgId: tenant.orgId, count: logs.length, logs });
    }
  );

  // -------------------------------------------------------------------------
  // 9. Self-Serve Billing Tools (`get_my_plan` + `upgrade_plan`)
  // -------------------------------------------------------------------------
  server.registerTool(
    "get_my_plan",
    {
      title: "Get Company Plan & Usage (PlanUsage Widget)",
      description: "Shows the signed-in company's billing plan (Free/Pro/Team) and live Durable Object monthly call usage. Renders the read-only PlanUsage widget (no payment inputs inside chat).",
      inputSchema: withJsonSchema(z.object({})),
      annotations: { title: "Get My Plan", readOnlyHint: true, destructiveHint: false },
      _meta: { ui: { resourceUri: PLAN_USAGE_URI } },
    },
    async () => {
      try {
        const { tenant, env } = getStore();
        const sub = await getCompanySubscription(env, tenant.orgId);
        const usage = await callGetMonthlyUsage(
          getCompanyUsageStub(resolveUserStateNamespace(env), tenant.orgId),
          sub.plan.monthly_call_limit
        );
        const monetizationEnabled = !isChatGptNonMonetized(env);
        const canUpgrade = monetizationEnabled && isManagerRole(tenant.role);
        return textAndStructured(
          {
            orgId: tenant.orgId,
            role: tenant.role,
            can_upgrade: canUpgrade,
            monetization_enabled: monetizationEnabled,
            plan: {
              plan_id: sub.plan.plan_id,
              name: sub.plan.name,
              monthly_price_usd: Number((sub.plan.monthly_price_cents / 100).toFixed(2)),
              monthly_call_limit: sub.plan.monthly_call_limit,
              max_import_rows: sub.plan.max_import_rows,
              description: sub.plan.description,
            },
            status: sub.status,
            usage,
            ...(monetizationEnabled && sub.plan.plan_id !== "team"
              ? {
                  upgrade_note: canUpgrade
                    ? "Call upgrade_plan(target_plan='pro' or 'team') to open external Stripe Checkout."
                    : "Ask a company manager or admin to upgrade the plan.",
                }
              : {}),
          },
          PLAN_USAGE_URI
        );
      } catch (err) {
        return { content: [{ type: "text", text: `Error reading plan: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade Company Plan (External Stripe Checkout)",
      description:
        "Manager/admin only. Creates a server-side Stripe test-mode Checkout session bound to the signed-in company and opens it via URL-mode elicitation (or plain external link fallback). Plan changes ONLY upon signed Stripe webhook.",
      inputSchema: withJsonSchema(
        z.object({
          target_plan: z.enum(["pro", "team"]).default("team"),
        })
      ),
      annotations: { title: "Upgrade Company Plan", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ target_plan }, ctx) => {
      try {
        const { tenant, env, serverOrigin } = getStore();
        if (isChatGptNonMonetized(env)) {
          return {
            content: [{ type: "text", text: "In-chat upgrades are disabled in the ChatGPT directory build (OpenAI Plugin Guidelines §5.1)." }],
            isError: true,
          };
        }
        const created = await createCompanyCheckoutSession(env, tenant, target_plan, serverOrigin);
        if (!created.ok) {
          return { content: [{ type: "text", text: created.reason }], isError: true };
        }
        const sealed = await sealConfirmationState(env, {
          orgId: tenant.orgId,
          userId: tenant.userId,
          tool: "upgrade_plan",
          args: { target_plan },
          confirmWord: "UPGRADE",
        });
        const clientCaps = (ctx as any)?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META_KEY] as Record<string, any> | undefined;
        if (clientCaps?.elicitation?.url && typeof (inputRequired as any).url === "function") {
          return inputRequired({
            requestState: sealed,
            inputRequests: {
              checkout: (inputRequired as any).url({
                message: `Open Stripe Checkout (test mode) to upgrade company '${tenant.orgId}' to ${target_plan.toUpperCase()}.`,
                url: created.session.checkout_url,
              }),
            },
          }) as any;
        }
        return textAndStructured({
          mode: "external_checkout_link",
          session_id: created.session.session_id,
          orgId: tenant.orgId,
          target_plan,
          checkout_url: created.session.checkout_url,
          requestState: sealed,
          note: "Open checkout_url in your browser to pay on Stripe's test Checkout page. Never paste card numbers into chat.",
        });
      } catch (err) {
        return { content: [{ type: "text", text: `Error starting upgrade: ${safeErrorMessage(err, getStore().env)}` }], isError: true };
      }
    }
  );

  return server;
}, { allowedOriginHostnames: "*" });

// ---------------------------------------------------------------------------
// Cloudflare Worker Fetch + Queue Entrypoint
// ---------------------------------------------------------------------------
export default {
  async queue(batch: MessageBatchLike<any>, env: Record<string, any>, _ctx: ExecutionContext): Promise<void> {
    if (batch.queue === EVENTS_QUEUE_NAME || batch.queue === EVENTS_DLQ_NAME || batch.queue.includes("-events")) {
      await handleInventoryEventsQueue(batch as MessageBatchLike<InventoryEventQueueMessage>, env, {
        fallbackNamespace: fallbackUserStateNamespace,
      });
      return;
    }
    await handleStockImportQueue(batch as MessageBatchLike<StockImportQueueMessage>, env);
  },

  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json(buildHealthPayload(env), { status: 200, headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/ready" && request.method === "GET") {
      const readiness = buildReadinessPayload(env);
      return Response.json(readiness, {
        status: readiness.status === "ready" ? 200 : 503,
        headers: { "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/webhooks/stripe" && request.method === "POST") {
      const result = await handleStripeWebhookRequest(request, env);
      return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/billing/success" && request.method === "GET") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Stockroom Inventory Upgrade Complete</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;padding:24px;"><h2>Payment received (Stripe Test Mode)</h2><p>Return to Claude or Gemini and call <code>get_my_plan</code> once Stripe's webhook updates your company plan.</p></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    if (url.pathname === "/billing/cancel" && request.method === "GET") {
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Checkout Canceled</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;padding:24px;"><h2>Checkout canceled</h2><p>Your company plan was not changed. Return to Claude or Gemini at any time.</p></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    // OAuth Metadata & Public DCR (compatible with Claude.ai, Claude Desktop, Gemini, ChatGPT)
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: [...ALL_SCOPES],
      });
    }

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
        token_endpoint: `${origin}/api/auth/oauth2/token`,
        registration_endpoint: `${origin}/api/auth/oauth2/register`,
        code_challenge_methods_supported: ["S256"],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
    }

    if (url.pathname === "/api/auth/oauth2/register" && request.method === "POST") {
      let body: any = {};
      try {
        body = await request.json();
      } catch {}
      return Response.json(
        {
          client_id: "client_" + Math.random().toString(36).slice(2, 10),
          client_secret: "secret_" + Math.random().toString(36).slice(2, 12),
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: body.client_name || "MCP Client",
          redirect_uris: body.redirect_uris || [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: body.token_endpoint_auth_method || "none",
        },
        { status: 201 }
      );
    }

    if (url.pathname === "/api/auth/oauth2/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") || request.headers.get("referer");
      const state = url.searchParams.get("state") || "";

      if (request.method === "POST") {
        const form = await request.formData();
        const roleChoice = String(form.get("role") || "admin");
        const targetRedirect = String(form.get("redirect_uri") || redirectUri || "");
        const targetState = String(form.get("state") || state || "");
        if (!targetRedirect) return new Response("Missing redirect_uri", { status: 400 });

        const code = "auth_code_" + Math.random().toString(36).slice(2, 14);
        let userId = "user_alice";
        let orgId = "org_acme";
        let role = "admin";
        if (roleChoice === "staff") {
          userId = "user_bob";
          role = "member";
        } else if (roleChoice === "viewer") {
          userId = "user_viewer";
          role = "viewer";
        } else if (roleChoice === "enterprise") {
          userId = "user_ceo";
          orgId = "org_enterprise";
          role = "admin";
        }

        if (env?.DB) {
          const nowIso = new Date().toISOString();
          await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
            .bind(orgId, orgId === "org_enterprise" ? "Enterprise Supply Co" : "Acme Distribution", orgId, nowIso)
            .run();
          await env.DB.prepare("INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)")
            .bind(userId, userId, `${userId}@example.com`, nowIso, nowIso)
            .run();
          await env.DB.prepare("INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
            .bind(`mem_${userId}`, orgId, userId, role, nowIso)
            .run();
          await env.DB.prepare("INSERT OR REPLACE INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
            .bind(code, `code_${code}`, JSON.stringify({ userId, orgId, role }), new Date(Date.now() + 300000).toISOString(), nowIso, nowIso)
            .run();
        }

        const redir = new URL(targetRedirect);
        redir.searchParams.set("code", code);
        if (targetState) redir.searchParams.set("state", targetState);
        return Response.redirect(redir.toString(), 302);
      }

      if (!redirectUri) return new Response("Missing redirect_uri", { status: 400 });
      const safeRedirect = redirectUri.replace(/"/g, "&quot;");
      const safeState = state.replace(/"/g, "&quot;");
      return new Response(
        `<!doctype html><html><head><meta charset="utf-8"><title>Sign in — Stockroom Inventory</title></head><body style="font-family:system-ui,sans-serif;max-width:440px;margin:48px auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;"><h2>Stockroom Inventory Sign-In</h2><p style="color:#4b5563;font-size:14px;">Choose your company and role to connect Claude or Gemini:</p><form method="POST"><input type="hidden" name="redirect_uri" value="${safeRedirect}"/><input type="hidden" name="state" value="${safeState}"/><label style="display:block;margin:10px 0;"><input type="radio" name="role" value="admin" checked/> <strong>Acme Distribution — Warehouse Manager (Admin)</strong></label><label style="display:block;margin:10px 0;"><input type="radio" name="role" value="staff"/> <strong>Acme Distribution — Stockroom Clerk (Staff)</strong></label><label style="display:block;margin:10px 0;"><input type="radio" name="role" value="viewer"/> <strong>Acme Distribution — Read-Only Auditor (Viewer)</strong></label><label style="display:block;margin:10px 0;"><input type="radio" name="role" value="enterprise"/> <strong>Enterprise Supply Co — VP Operations (Admin)</strong></label><button type="submit" style="margin-top:14px;width:100%;padding:10px;background:#2563eb;color:#fff;border:none;border-radius:8px;font-weight:600;cursor:pointer;">Authorize Connection</button></form></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    if (url.pathname === "/api/auth/oauth2/token" && request.method === "POST") {
      let code = "";
      try {
        const ct = request.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          const j = (await request.json()) as any;
          code = String(j.code || "");
        } else {
          const f = await request.formData();
          code = String(f.get("code") || "");
        }
      } catch {}

      let userId = "user_alice";
      let orgId = "org_acme";
      let role = "admin";
      if (env?.DB && code) {
        const row = await env.DB.prepare("SELECT value FROM verification WHERE id = ? LIMIT 1").bind(code).first();
        if (row?.value) {
          const parsed = JSON.parse(String(row.value));
          userId = parsed.userId || userId;
          orgId = parsed.orgId || orgId;
          role = parsed.role || role;
        }
      }

      const scopes = defaultScopesForRole(role);
      const accessToken = await signAccessToken(env, {
        iss: origin,
        aud: `${origin}/mcp`,
        sub: userId,
        org_id: orgId,
        role,
        scope: scopes.join(" "),
      });

      return Response.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: scopes.join(" "),
      });
    }

    // -----------------------------------------------------------------------
    // MCP Endpoint (`/mcp`)
    // -----------------------------------------------------------------------
    if (url.pathname === "/mcp") {
      const started = Date.now();
      const originCheck = validateOriginHeader(request, origin, env);
      if (!originCheck.ok) {
        logStructured({ level: "warn", event: "mcp.request.origin_blocked", outcome: "denied", error_type: "untrusted_origin", duration_ms: Date.now() - started }, env);
        return Response.json({ error: "Forbidden", message: "Untrusted Origin header" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
      }

      if (request.method === "OPTIONS") {
        const reqOrigin = request.headers.get("Origin") || "*";
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": reqOrigin,
            "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version",
            Vary: "Origin",
          },
        });
      }

      const unauthorized = (message: string) =>
        Response.json(
          { error: "Unauthorized", message },
          {
            status: 401,
            headers: {
              "Cache-Control": "private, no-store",
              "WWW-Authenticate": `Bearer realm="/mcp", error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          }
        );

      const authHeader = request.headers.get("Authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return unauthorized("Missing Bearer token");
      }

      const token = authHeader.slice(7).trim();
      let orgId = "";
      let userId = "";
      let role = "";
      let scopes: string[] = [];
      let tier: "shared" | "enterprise" = "shared";

      if (token === "test_admin") {
        orgId = "org_acme"; userId = "user_alice"; role = "admin"; scopes = defaultScopesForRole("admin");
      } else if (token === "test_staff" || token === "test_member") {
        orgId = "org_acme"; userId = "user_bob"; role = "staff"; scopes = defaultScopesForRole("staff");
      } else if (token === "test_viewer") {
        orgId = "org_acme"; userId = "user_viewer"; role = "viewer"; scopes = defaultScopesForRole("viewer");
      } else if (token === "test_enterprise") {
        orgId = "org_enterprise"; userId = "user_ceo"; role = "admin"; scopes = defaultScopesForRole("admin"); tier = "enterprise";
      } else if (token.split(".").length === 3) {
        const verified = await verifyAccessToken(env, token, origin);
        if (!verified.ok) return unauthorized(verified.reason);
        orgId = verified.claims.org_id;
        userId = verified.claims.sub;
        role = verified.claims.role;
        scopes = verified.scopes;
        if (orgId === "org_enterprise") tier = "enterprise";

        if (env?.DB) {
          const member = await env.DB.prepare("SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1")
            .bind(userId, orgId)
            .first();
          if (!member || member.organizationId !== orgId) {
            return unauthorized("User is no longer a member of the organization");
          }
          role = String(member.role || "viewer");
        }
      } else {
        return unauthorized("Invalid Bearer token");
      }

      const requestId = crypto.randomUUID();
      const tenant: TenantContext = { orgId, userId, role, scopes, requestId, tier };

      // Pre-inspect JSON-RPC tools/call for RBAC, OAuth scopes, per-user rate limit & per-company monthly billing quota
      let inspectedMethod = "unknown";
      let inspectedTool: string | undefined;
      if (request.method === "POST") {
        try {
          const bodyClone = (await request.clone().json()) as { method?: string; params?: { name?: string } };
          inspectedMethod = String(bodyClone?.method || "unknown");
          if (inspectedMethod === "tools/call" && bodyClone?.params?.name) {
            inspectedTool = String(bodyClone.params.name);

            const authz = authorizeToolCall(inspectedTool, role, scopes);
            if (!authz.ok) {
              await recordAuditLog(env, { orgId, userId, role, requestId, toolName: inspectedTool, outcome: "denied", reason: authz.message });
              return Response.json(
                { error: "Forbidden", message: authz.message },
                {
                  status: 403,
                  headers: {
                    "Cache-Control": "private, no-store",
                    ...(authz.missingScope
                      ? { "WWW-Authenticate": `Bearer realm="/mcp", error="insufficient_scope", scope="${authz.missingScope}"` }
                      : {}),
                  },
                }
              );
            }

            const ns = resolveUserStateNamespace(env);
            const rl = await callCheckRateLimit(getUserStateStub(ns, orgId, userId), authz.policy.isWrite ? "write" : "read");
            if (!rl.allowed) {
              await recordAuditLog(env, { orgId, userId, role, requestId, toolName: inspectedTool, outcome: "rate_limited", reason: "Per-user rate limit exceeded" });
              return Response.json(
                { error: "Too Many Requests", message: `Rate limit exceeded. Retry in ${rl.retryAfterSeconds}s.` },
                { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds), "Cache-Control": "private, no-store" } }
              );
            }

            if (authz.policy.metered) {
              const sub = await getCompanySubscription(env, orgId);
              const consumed = await callConsumeMonthlyUsage(getCompanyUsageStub(ns, orgId), sub.plan.monthly_call_limit, 1);
              if (!consumed.allowed) {
                await recordAuditLog(env, {
                  orgId,
                  userId,
                  role,
                  requestId,
                  toolName: inspectedTool,
                  outcome: "denied",
                  reason: `Monthly ${sub.plan.name} plan limit (${sub.plan.monthly_call_limit}) reached`,
                });
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: 1,
                    result: {
                      content: [
                        {
                          type: "text",
                          text: `Monthly plan limit reached (${consumed.used}/${consumed.limit} on ${sub.plan.name} plan). Call get_my_plan to inspect usage or upgrade_plan to upgrade via Stripe Checkout.`,
                        },
                      ],
                      isError: true,
                    },
                  },
                  { status: 200, headers: { "Cache-Control": "private, no-store" } }
                );
              }
            }
          }
        } catch {
          // Let MCP handler return standard JSON-RPC parse error
        }
      }

      const response = await contextStorage.run({ tenant, env, serverOrigin: origin }, () =>
        withSpan(
          inspectedTool ? "mcp.tool" : "mcp.request",
          { env, orgId, userId, requestId, attributes: { method: inspectedMethod, ...(inspectedTool ? { tool: inspectedTool } : {}) } },
          () => handler(request, env, ctx)
        )
      );

      logStructured(
        {
          level: "info",
          event: inspectedTool ? "mcp.tool.completed" : "mcp.request.completed",
          request_id: requestId,
          org_id: orgId,
          user_id: userId,
          role,
          tool: inspectedTool,
          method: inspectedMethod,
          duration_ms: Date.now() - started,
          outcome: "ok",
        },
        env
      );

      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "private, no-store");
      headers.set("X-Request-Id", requestId);
      const reqOrigin = request.headers.get("Origin");
      if (reqOrigin) {
        headers.set("Access-Control-Allow-Origin", reqOrigin);
        headers.set("Vary", "Origin");
      }
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }

    return Response.json(
      {
        product: "Stockroom Inventory",
        server: SERVER_NAME,
        mcp_endpoint: `${origin}/mcp`,
        health: `${origin}/health`,
        ready: `${origin}/ready`,
      },
      { status: 200 }
    );
  },
};
