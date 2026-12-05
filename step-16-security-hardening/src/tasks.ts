import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import {
  getReportForOrg,
  isTerminalReportStatus,
  LARGE_REPORT_CONFIRM_EVENT_TYPE,
  listReportsForOrg,
  mapReportToMcpTask,
  markReportCancelled,
  verifyStarterAuthority,
  type LargeReportConfirmEventPayload,
  type McpTaskObject,
  type SalesReportWorkflowParams,
  type WorkflowBindingLike,
} from "./workflow.js";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const RELATED_TASK_META_KEY = "io.modelcontextprotocol/related-task";

export interface TasksExtensionContext {
  getTenant: () => { orgId: string; userId: string; role: string; requestId: string } | undefined;
  getEnv: () => Record<string, any> | undefined;
  getWorkflowBinding: () => WorkflowBindingLike<SalesReportWorkflowParams>;
  enforceWriteLimit: () => Promise<{ ok: true } | { ok: false; message: string }>;
  taskStatusResourceUri: string;
}

const GetTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(120),
});

const ListTasksParamsSchema = z.object({
  cursor: z.string().trim().max(64).optional(),
});

const TaskResultParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(120),
});

const CancelTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(120),
});

const UpdateTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(120),
  action: z.enum(["accept", "decline", "cancel"]).optional(),
  content: z.record(z.string(), z.unknown()).optional(),
  inputResponses: z.record(z.string(), z.unknown()).optional(),
});

async function readWorkflowStatusSafe(
  workflow: WorkflowBindingLike<SalesReportWorkflowParams>,
  taskId: string
): Promise<{ status: string | null; error: string | null }> {
  try {
    const handle = await workflow.get(taskId);
    const st = await handle.status();
    return { status: st.status, error: st.error?.message ?? null };
  } catch {
    return { status: null, error: null };
  }
}

function parseConfirmationAnswer(params: z.infer<typeof UpdateTaskParamsSchema>): {
  action: "accept" | "decline" | "cancel";
  confirmed: boolean;
} {
  // Support both direct { action, content: { confirm } } and 2026-style inputResponses
  let action = params.action;
  let content = params.content;

  if (!action && params.inputResponses) {
    const firstResp = Object.values(params.inputResponses)[0] as any;
    if (firstResp && typeof firstResp === "object") {
      if (
        firstResp.action === "accept" ||
        firstResp.action === "decline" ||
        firstResp.action === "cancel"
      ) {
        action = firstResp.action;
      }
      if (firstResp.content && typeof firstResp.content === "object") {
        content = firstResp.content as Record<string, unknown>;
      }
    }
  }

  const finalAction: "accept" | "decline" | "cancel" = action ?? "accept";
  const confirmed =
    finalAction === "accept" &&
    (content === undefined || content.confirm === undefined ? true : Boolean(content.confirm));
  return { action: finalAction, confirmed };
}

/**
 * Attaches the MCP Tasks extension (tasks/get, tasks/list, tasks/result, tasks/cancel,
 * tasks/update) to an McpServer, backed by Step 13's GenerateSalesReportWorkflow and Neon RLS.
 */
export function attachTasksExtension(mcp: McpServer, deps: TasksExtensionContext): void {
  const server = mcp.server as any;

  // Declare BOTH legacy 2025-11-25 `tasks` capability and 2026 extension capability
  server.registerCapabilities({
    tasks: {
      list: {},
      cancel: {},
      requests: {
        tools: {
          call: {},
        },
      },
    },
    extensions: {
      [TASKS_EXTENSION_ID]: {
        list: {},
        cancel: {},
        update: {},
        requests: {
          tools: {
            call: {},
          },
        },
      },
    },
  });

  // 1. tasks/get — strictly scoped to caller's company (orgId)
  server.setRequestHandler(
    "tasks/get",
    { params: GetTaskParamsSchema },
    async (params: z.infer<typeof GetTaskParamsSchema>): Promise<McpTaskObject> => {
      const tenant = deps.getTenant();
      if (!tenant) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Unauthorized: missing tenant context");
      }

      const report = await getReportForOrg(deps.getEnv(), tenant.orgId, params.taskId);
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task '${params.taskId}' was not found for your company.`
        );
      }

      const wfState = await readWorkflowStatusSafe(deps.getWorkflowBinding(), params.taskId);
      return mapReportToMcpTask(report, wfState.status, wfState.error);
    }
  );

  // 2. tasks/list — strictly scoped to caller's company (orgId), private cacheScope
  server.setRequestHandler(
    "tasks/list",
    { params: ListTasksParamsSchema },
    async (params: z.infer<typeof ListTasksParamsSchema>) => {
      const tenant = deps.getTenant();
      if (!tenant) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Unauthorized: missing tenant context");
      }

      const page = await listReportsForOrg(deps.getEnv(), tenant.orgId, params.cursor, 20);
      const tasks = page.reports.map((report) => mapReportToMcpTask(report));
      return {
        tasks,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        cacheScope: "private",
      };
    }
  );

  // 3. tasks/result — returns the saved report as a standard CallToolResult when completed
  server.setRequestHandler(
    "tasks/result",
    { params: TaskResultParamsSchema },
    async (params: z.infer<typeof TaskResultParamsSchema>) => {
      const tenant = deps.getTenant();
      if (!tenant) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Unauthorized: missing tenant context");
      }

      const report = await getReportForOrg(deps.getEnv(), tenant.orgId, params.taskId);
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task '${params.taskId}' was not found for your company.`
        );
      }

      const wfState = await readWorkflowStatusSafe(deps.getWorkflowBinding(), params.taskId);
      const task = mapReportToMcpTask(report, wfState.status, wfState.error);

      if (task.status === "working" || task.status === "input_required") {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          task.status === "input_required"
            ? `Task '${params.taskId}' is waiting for user confirmation (input_required). Answer it with tasks/update before fetching the result.`
            : `Task '${params.taskId}' is still '${report.status}' (${task.statusMessage}). Poll tasks/get until it completes.`
        );
      }

      if (task.status === "cancelled" || task.status === "failed") {
        const reason =
          report.refusal_reason ||
          report.error_message ||
          wfState.error ||
          `Task '${params.taskId}' ended with status '${task.status}'.`;
        return {
          content: [{ type: "text", text: reason }],
          structuredContent: {
            taskId: report.report_id,
            orgId: report.org_id,
            status: task.status,
            report_status: report.status,
            reason,
          },
          isError: true,
          _meta: {
            [RELATED_TASK_META_KEY]: { taskId: report.report_id },
            ui: { resourceUri: deps.taskStatusResourceUri },
          },
        };
      }

      const payload = {
        taskId: report.report_id,
        report_id: report.report_id,
        orgId: report.org_id,
        year: report.report_year,
        months: report.report_months,
        status: report.status,
        task_status: task.status,
        order_count: report.order_count,
        total_revenue: report.total_revenue,
        approved_by: report.approved_by,
        published_at: report.published_at,
        summary: report.summary_json,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        _meta: {
          [RELATED_TASK_META_KEY]: { taskId: report.report_id },
          ui: { resourceUri: deps.taskStatusResourceUri },
        },
      };
    }
  );

  // 4. tasks/cancel — verifies company ownership, terminates Workflow run, marks cancelled
  server.setRequestHandler(
    "tasks/cancel",
    { params: CancelTaskParamsSchema },
    async (params: z.infer<typeof CancelTaskParamsSchema>): Promise<McpTaskObject> => {
      const tenant = deps.getTenant();
      if (!tenant) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Unauthorized: missing tenant context");
      }

      const limit = await deps.enforceWriteLimit();
      if (!limit.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, limit.message);
      }

      const report = await getReportForOrg(deps.getEnv(), tenant.orgId, params.taskId);
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task '${params.taskId}' was not found for your company.`
        );
      }

      if (report.user_id !== tenant.userId && tenant.role.toLowerCase() !== "admin") {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Forbidden: only the user who started task '${params.taskId}' or a company admin can cancel it.`
        );
      }

      if (report.status === "cancelled") {
        return mapReportToMcpTask(report, "terminated");
      }

      if (isTerminalReportStatus(report.status)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task '${params.taskId}' is already in terminal status '${report.status}' and cannot be cancelled.`
        );
      }

      // Terminate the underlying Cloudflare Workflow run
      try {
        const instance = await deps.getWorkflowBinding().get(params.taskId);
        await instance.terminate();
      } catch {
        // Instance may already be terminated or expired; persist cancelled state in Neon regardless.
      }

      const reason = `Cancelled by user '${tenant.userId}' via tasks/cancel.`;
      await markReportCancelled(deps.getEnv(), tenant.orgId, params.taskId, tenant.userId, reason);
      const updated = (await getReportForOrg(deps.getEnv(), tenant.orgId, params.taskId)) ?? {
        ...report,
        status: "cancelled" as const,
        current_step: "cancelled",
        refusal_reason: reason,
        cancelled_by: tenant.userId,
        cancelled_at: new Date().toISOString(),
        elicitation_json: null,
      };

      return mapReportToMcpTask(updated, "terminated");
    }
  );

  // 5. tasks/update — delivers elicitation confirmation answer for input_required tasks.
  // Enforces: same company + same starting user + user is STILL an active D1 member!
  server.setRequestHandler(
    "tasks/update",
    { params: UpdateTaskParamsSchema },
    async (params: z.infer<typeof UpdateTaskParamsSchema>): Promise<McpTaskObject> => {
      const tenant = deps.getTenant();
      if (!tenant) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Unauthorized: missing tenant context");
      }

      const limit = await deps.enforceWriteLimit();
      if (!limit.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, limit.message);
      }

      const report = await getReportForOrg(deps.getEnv(), tenant.orgId, params.taskId);
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task '${params.taskId}' was not found for your company.`
        );
      }

      if (report.user_id !== tenant.userId) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task '${params.taskId}' can only be answered by the user who started it.`
        );
      }

      if (report.status !== "input_required") {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task '${params.taskId}' is currently '${report.status}', not 'input_required'.`
        );
      }

      // Runtime authority re-check: verify starter is STILL an active member in D1 right now!
      const memberCheck = await verifyStarterAuthority(deps.getEnv(), tenant.orgId, tenant.userId);
      if (!memberCheck.authorized) {
        try {
          const instance = await deps.getWorkflowBinding().get(params.taskId);
          await instance.terminate();
        } catch {}
        const reason = `Cancelled while waiting for input: ${memberCheck.reason}`;
        await markReportCancelled(deps.getEnv(), tenant.orgId, params.taskId, tenant.userId, reason);
        const updated = (await getReportForOrg(deps.getEnv(), tenant.orgId, params.taskId)) ?? {
          ...report,
          status: "cancelled" as const,
          current_step: "cancelled",
          refusal_reason: reason,
          elicitation_json: null,
        };
        return mapReportToMcpTask(updated, "terminated");
      }

      const { action, confirmed } = parseConfirmationAnswer(params);
      const eventPayload: LargeReportConfirmEventPayload = {
        orgId: tenant.orgId,
        userId: tenant.userId,
        action,
        confirmed,
        respondedAt: new Date().toISOString(),
      };

      const instance = await deps.getWorkflowBinding().get(params.taskId);
      await instance.sendEvent({
        type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
        payload: eventPayload,
      });

      const refreshed = (await getReportForOrg(deps.getEnv(), tenant.orgId, params.taskId)) ?? report;
      const wfState = await readWorkflowStatusSafe(deps.getWorkflowBinding(), params.taskId);
      return mapReportToMcpTask(refreshed, wfState.status, wfState.error);
    }
  );
}
