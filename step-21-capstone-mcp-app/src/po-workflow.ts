/**
 * Step 21 Capstone Durable Purchase-Order Approval Workflow
 * (`learn-mcp-step-21-po-approval`)
 *
 * Orchestrates the multi-step PO lifecycle:
 *  1. `verify-requester-authority`: Re-checks requester membership + active company billing.
 *  2. `wait-for-manager-approval`: Pauses durably via `step.waitForEvent("po.approval")`.
 *  3. `verify-approver-and-send`: Re-checks approver's LIVE D1 role (`manager`/`admin`/`owner`)
 *     AND active company billing right before marking PO `sent` and emitting `po.approved`.
 *  4. `wait-for-delivery`: Pauses durably via `step.waitForEvent("po.delivery")`.
 *  5. `record-delivery-receipt`: Re-checks active billing, posts normalized `receipt` rows
 *     into `inv_stock_movements`, marks PO `received`, and emits `delivery.received`.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { hasTenantDatabase, runTenantTransaction } from "./tenant-db.js";
import { verifyBillingForBackgroundWork } from "./billing.js";
import { isManagerRole } from "./security.js";
import { testInvStore } from "./inventory-data.js";
import { buildInventoryEvent, insertOutboxEventInTx, publishEventsToQueue, type TenantEnvelope } from "./events.js";

export const PO_WORKFLOW_NAME = "learn-mcp-step-21-po-approval";
export const PO_APPROVAL_EVENT_TYPE = "po.approval";
export const PO_DELIVERY_EVENT_TYPE = "po.delivery";

export interface PoWorkflowParams {
  poId: string;
  tenant: TenantEnvelope;
}

export interface PoApprovalPayload {
  orgId: string;
  approverUserId: string;
  decision: "approve" | "reject";
  note?: string;
}

export interface PoDeliveryPayload {
  orgId: string;
  receiverUserId: string;
  packingSlipRef?: string;
}

export interface WorkflowInstanceHandleLike {
  id: string;
  status(): Promise<{ status: string; error?: unknown; output?: unknown }>;
  sendEvent(event: { type: string; payload: unknown }): Promise<void>;
  terminate(): Promise<void>;
}

export interface WorkflowBindingLike<P> {
  create(opts: { id?: string; params: P }): Promise<WorkflowInstanceHandleLike>;
  get(id: string): Promise<WorkflowInstanceHandleLike>;
}

async function verifyLiveD1Role(
  env: Record<string, any> | undefined,
  orgId: string,
  userId: string,
  requireManager: boolean
): Promise<{ ok: true; role: string } | { ok: false; reason: string }> {
  if (!env?.DB) {
    return { ok: true, role: requireManager ? "admin" : "staff" };
  }
  const row = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
  )
    .bind(userId, orgId)
    .first();
  if (!row || row.organizationId !== orgId) {
    return { ok: false, reason: `Refused: user '${userId}' is no longer a member of company '${orgId}'.` };
  }
  const role = String(row.role || "").toLowerCase();
  if (requireManager && !isManagerRole(role)) {
    return {
      ok: false,
      reason: `Refused: approver '${userId}' live role is '${role || "none"}' (must be manager/admin/owner).`,
    };
  }
  return { ok: true, role };
}

async function markPoStatus(
  env: Record<string, any> | undefined,
  orgId: string,
  poId: string,
  patch: {
    status: "pending_approval" | "sent" | "received" | "cancelled" | "refused";
    workflow_step: string;
    approved_by?: string | null;
    refusal_reason?: string | null;
  }
): Promise<void> {
  const nowIso = new Date().toISOString();
  if (!hasTenantDatabase(env)) {
    const rec = testInvStore.purchaseOrders.get(`${orgId}:${poId}`);
    if (!rec) return;
    rec.status = patch.status;
    rec.workflow_step = patch.workflow_step;
    rec.updated_at = nowIso;
    if (patch.approved_by !== undefined) {
      rec.approved_by = patch.approved_by;
      rec.approved_at = patch.approved_by ? nowIso : null;
    }
    if (patch.status === "received") rec.received_at = nowIso;
    if (patch.refusal_reason !== undefined) rec.refusal_reason = patch.refusal_reason;
    return;
  }

  await runTenantTransaction(env, orgId, "po.update_status", async (client) => {
    await client.query(
      `UPDATE inv_purchase_orders
       SET status = $3,
           workflow_step = $4,
           approved_by = COALESCE($5, approved_by),
           approved_at = CASE WHEN $5 IS NOT NULL THEN NOW() ELSE approved_at END,
           received_at = CASE WHEN $3 = 'received' THEN NOW() ELSE received_at END,
           refusal_reason = COALESCE($6, refusal_reason),
           updated_at = NOW()
       WHERE org_id = $1 AND po_id = $2;`,
      [orgId, poId, patch.status, patch.workflow_step, patch.approved_by ?? null, patch.refusal_reason ?? null]
    );
  });
}

export class PurchaseOrderApprovalWorkflow extends WorkflowEntrypoint<Record<string, any>, PoWorkflowParams> {
  async run(event: WorkflowEvent<PoWorkflowParams>, step: WorkflowStep): Promise<Record<string, unknown>> {
    const { poId, tenant } = event.payload;

    // Step 1: Verify requester authority & active subscription
    const startCheck = await step.do("verify-requester-authority", async () => {
      const billing = await verifyBillingForBackgroundWork(this.env, tenant.orgId, { kind: "report" });
      if (!billing.ok) {
        await markPoStatus(this.env, tenant.orgId, poId, {
          status: "refused",
          workflow_step: "refused_billing",
          refusal_reason: billing.reason,
        });
        return { ok: false, reason: billing.reason };
      }
      const member = await verifyLiveD1Role(this.env, tenant.orgId, tenant.userId, false);
      if (!member.ok) {
        await markPoStatus(this.env, tenant.orgId, poId, {
          status: "refused",
          workflow_step: "refused_authority",
          refusal_reason: member.reason,
        });
        return { ok: false, reason: member.reason };
      }
      return { ok: true, reason: "" };
    });

    if (!startCheck.ok) {
      return { poId, status: "refused", reason: startCheck.reason };
    }

    // Step 2: Durably wait for manager approval
    const approvalEvt = await step.waitForEvent<PoApprovalPayload>("wait-for-manager-approval", {
      type: PO_APPROVAL_EVENT_TYPE,
      timeout: "14 days",
    });

    // Step 3: Re-check approver's LIVE D1 role + active billing before sending PO
    const sendResult = await step.do("verify-approver-and-send", async () => {
      const payload = approvalEvt.payload;
      if (payload.orgId !== tenant.orgId) {
        const reason = "Refused: cross-company approval event rejected.";
        await markPoStatus(this.env, tenant.orgId, poId, { status: "refused", workflow_step: "refused_tenant", refusal_reason: reason });
        return { ok: false, reason };
      }
      if (payload.decision === "reject") {
        const reason = payload.note || "Rejected by warehouse manager.";
        await markPoStatus(this.env, tenant.orgId, poId, { status: "cancelled", workflow_step: "rejected", refusal_reason: reason });
        return { ok: false, reason };
      }

      const billing = await verifyBillingForBackgroundWork(this.env, tenant.orgId, { kind: "report" });
      if (!billing.ok) {
        await markPoStatus(this.env, tenant.orgId, poId, { status: "refused", workflow_step: "refused_billing", refusal_reason: billing.reason });
        return { ok: false, reason: billing.reason };
      }

      const roleCheck = await verifyLiveD1Role(this.env, tenant.orgId, payload.approverUserId, true);
      if (!roleCheck.ok) {
        await markPoStatus(this.env, tenant.orgId, poId, { status: "refused", workflow_step: "refused_role", refusal_reason: roleCheck.reason });
        return { ok: false, reason: roleCheck.reason };
      }

      await markPoStatus(this.env, tenant.orgId, poId, {
        status: "sent",
        workflow_step: "awaiting_delivery",
        approved_by: payload.approverUserId,
      });

      const evt = buildInventoryEvent(tenant, "po.approved", `po_approved:${poId}`, {
        po_id: poId,
        approved_by: payload.approverUserId,
        note: payload.note || "Approved and sent to supplier",
      });

      if (hasTenantDatabase(this.env)) {
        await runTenantTransaction(this.env, tenant.orgId, "events.outbox.po_approved", async (client) => {
          await insertOutboxEventInTx(client, evt);
        });
      } else {
        await insertOutboxEventInTx(null, evt);
      }
      await publishEventsToQueue(this.env, [evt]);

      return { ok: true, reason: "" };
    });

    if (!sendResult.ok) {
      return { poId, status: "refused", reason: sendResult.reason };
    }

    // Step 4: Durably wait for warehouse dock delivery confirmation
    const deliveryEvt = await step.waitForEvent<PoDeliveryPayload>("wait-for-delivery", {
      type: PO_DELIVERY_EVENT_TYPE,
      timeout: "30 days",
    });

    // Step 5: Post normalized `receipt` rows into inv_stock_movements & emit `delivery.received`
    const receiptResult = await step.do("record-delivery-receipt", async () => {
      const payload = deliveryEvt.payload;
      if (payload.orgId !== tenant.orgId) {
        return { ok: false, reason: "Cross-company delivery event rejected." };
      }
      const billing = await verifyBillingForBackgroundWork(this.env, tenant.orgId, { kind: "report" });
      if (!billing.ok) {
        await markPoStatus(this.env, tenant.orgId, poId, { status: "refused", workflow_step: "refused_billing", refusal_reason: billing.reason });
        return { ok: false, reason: billing.reason };
      }

      const evt = buildInventoryEvent(tenant, "delivery.received", `po_delivered:${poId}`, {
        po_id: poId,
        received_by: payload.receiverUserId,
        packing_slip_ref: payload.packingSlipRef || null,
      });

      if (!hasTenantDatabase(this.env)) {
        const lines = testInvStore.poLines.filter((l) => l.org_id === tenant.orgId && l.po_id === poId);
        for (const line of lines) {
          const movId = `mov_rcpt_${poId}_${line.sku}`;
          if (!testInvStore.movements.some((m) => m.org_id === tenant.orgId && m.movement_id === movId)) {
            testInvStore.movements.push({
              movement_id: movId,
              org_id: tenant.orgId,
              sku: line.sku,
              movement_type: "receipt",
              quantity_delta: line.quantity,
              reason: `PO ${poId} delivery received${payload.packingSlipRef ? ` (${payload.packingSlipRef})` : ""}`,
              reference_id: poId,
              created_by: payload.receiverUserId,
              created_at: new Date().toISOString(),
            });
          }
        }
        await markPoStatus(this.env, tenant.orgId, poId, { status: "received", workflow_step: "received" });
        await insertOutboxEventInTx(null, evt);
        await publishEventsToQueue(this.env, [evt]);
        return { ok: true, linesReceived: lines.length };
      }

      const linesReceived = await runTenantTransaction(this.env, tenant.orgId, "po.record_delivery", async (client) => {
        const lRes = await client.query(
          "SELECT sku, quantity FROM inv_po_lines WHERE org_id = $1 AND po_id = $2;",
          [tenant.orgId, poId]
        );
        for (const r of lRes.rows) {
          const movId = `mov_rcpt_${poId}_${String(r.sku)}`;
          await client.query(
            `INSERT INTO inv_stock_movements (org_id, movement_id, sku, movement_type, quantity_delta, reason, reference_id, created_by)
             VALUES ($1, $2, $3, 'receipt', $4, $5, $6, $7)
             ON CONFLICT (org_id, movement_id) DO NOTHING;`,
            [
              tenant.orgId,
              movId,
              String(r.sku),
              Number(r.quantity),
              `PO ${poId} delivery received${payload.packingSlipRef ? ` (${payload.packingSlipRef})` : ""}`,
              poId,
              payload.receiverUserId,
            ]
          );
        }
        await client.query(
          `UPDATE inv_purchase_orders
           SET status = 'received', workflow_step = 'received', received_at = NOW(), updated_at = NOW()
           WHERE org_id = $1 AND po_id = $2;`,
          [tenant.orgId, poId]
        );
        await insertOutboxEventInTx(client, evt);
        return lRes.rows.length;
      });
      await publishEventsToQueue(this.env, [evt]);
      return { ok: true, linesReceived };
    });

    return { poId, status: receiptResult.ok ? "received" : "refused", ...receiptResult };
  }
}

// ---------------------------------------------------------------------------
// Deterministic In-Memory Workflow Binding for Vitest
// ---------------------------------------------------------------------------
interface InMemoryPoRun {
  id: string;
  status: string;
  terminated: boolean;
  waitingEventType: string | null;
  bufferedEvents: Array<{ type: string; payload: unknown }>;
  resolveEvent: ((e: { type: string; payload: unknown; timestamp: Date }) => void) | null;
  rejectEvent: ((err: Error) => void) | null;
  waiters: Array<{ eventType?: string; resolve: () => void }>;
  donePromise: Promise<void>;
  output?: unknown;
  error?: unknown;
}

export class InMemoryPoWorkflowBinding implements WorkflowBindingLike<PoWorkflowParams> {
  private readonly runs = new Map<string, InMemoryPoRun>();
  private envGetter: () => Record<string, any> = () => ({});

  setEnvGetter(fn: () => Record<string, any>): void {
    this.envGetter = fn;
  }

  clear(): void {
    this.runs.clear();
  }

  async create(opts: { id?: string; params: PoWorkflowParams }): Promise<WorkflowInstanceHandleLike> {
    const id = opts.id ?? `wf_${Date.now()}`;
    const record: InMemoryPoRun = {
      id,
      status: "running",
      terminated: false,
      waitingEventType: null,
      bufferedEvents: [],
      resolveEvent: null,
      rejectEvent: null,
      waiters: [],
      donePromise: Promise.resolve(),
    };
    this.runs.set(id, record);

    const stepMock = {
      do: async <T>(_name: string, fn: () => Promise<T>): Promise<T> => {
        if (record.terminated) throw new Error("Workflow terminated");
        return fn();
      },
      sleep: async () => {},
      sleepUntil: async () => {},
      waitForEvent: async <T>(_name: string, waitOpts: { type: string }) => {
        if (record.terminated) throw new Error("Workflow terminated");
        const idx = record.bufferedEvents.findIndex((e) => e.type === waitOpts.type);
        if (idx >= 0) {
          const [evt] = record.bufferedEvents.splice(idx, 1);
          return { payload: evt.payload as Readonly<T>, timestamp: new Date(), type: evt.type };
        }
        record.status = "waiting";
        record.waitingEventType = waitOpts.type;
        const keep: typeof record.waiters = [];
        for (const w of record.waiters) {
          if (!w.eventType || w.eventType === waitOpts.type) w.resolve();
          else keep.push(w);
        }
        record.waiters = keep;
        return new Promise((resolve, reject) => {
          record.resolveEvent = (e) => {
            record.status = "running";
            record.waitingEventType = null;
            record.resolveEvent = null;
            record.rejectEvent = null;
            resolve(e as any);
          };
          record.rejectEvent = (err) => {
            record.waitingEventType = null;
            record.resolveEvent = null;
            record.rejectEvent = null;
            reject(err);
          };
        });
      },
    } as unknown as WorkflowStep;

    const wf = new PurchaseOrderApprovalWorkflow({} as any, this.envGetter());
    record.donePromise = wf
      .run(
        { payload: opts.params, timestamp: new Date(), instanceId: id, workflowName: PO_WORKFLOW_NAME },
        stepMock
      )
      .then((out) => {
        if (!record.terminated) {
          record.status = "complete";
          record.output = out;
        }
      })
      .catch((err) => {
        if (!record.terminated) {
          record.status = "errored";
          record.error = String(err);
        }
      });

    return this.handleFor(record);
  }

  async get(id: string): Promise<WorkflowInstanceHandleLike> {
    const rec = this.runs.get(id);
    if (!rec) throw new Error(`Workflow instance '${id}' not found.`);
    return this.handleFor(rec);
  }

  async waitUntilWaiting(id: string, eventType?: string): Promise<void> {
    const rec = this.runs.get(id);
    if (!rec) throw new Error(`Run '${id}' not found`);
    if (
      (rec.status === "waiting" && (!eventType || rec.waitingEventType === eventType)) ||
      rec.status === "complete" ||
      rec.status === "errored" ||
      rec.terminated
    ) {
      return;
    }
    await new Promise<void>((resolve) => rec.waiters.push({ eventType, resolve }));
  }

  async waitUntilDone(id: string): Promise<void> {
    const rec = this.runs.get(id);
    if (!rec) throw new Error(`Run '${id}' not found`);
    await rec.donePromise;
  }

  private handleFor(rec: InMemoryPoRun): WorkflowInstanceHandleLike {
    return {
      id: rec.id,
      status: async () => ({ status: rec.status, error: rec.error, output: rec.output }),
      sendEvent: async ({ type, payload }) => {
        if (rec.terminated) throw new Error(`Workflow '${rec.id}' is terminated.`);
        if (rec.waitingEventType === type && rec.resolveEvent) {
          rec.resolveEvent({ type, payload, timestamp: new Date() });
        } else {
          rec.bufferedEvents.push({ type, payload });
        }
      },
      terminate: async () => {
        rec.terminated = true;
        rec.status = "terminated";
        if (rec.rejectEvent) rec.rejectEvent(new Error("Terminated"));
        for (const w of rec.waiters.splice(0)) w.resolve();
      },
    };
  }
}

export const testPoWorkflow = new InMemoryPoWorkflowBinding();
