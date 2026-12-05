/**
 * Skills over MCP for Stockroom Inventory (`learn-mcp-step-21`):
 *  - Shared skill: `skill://stockroom-inv/weekly-reorder-review/SKILL.md`
 *  - Per-company private skill: `skill://stockroom-inv/company/<orgId>/reorder-playbook/SKILL.md`
 *    (served strictly to the signed-in company with `cacheScope: "private"`).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { WEEKLY_REORDER_SKILL_MD } from "./generated.js";

export const SHARED_SKILL_URI = "skill://stockroom-inv/weekly-reorder-review/SKILL.md";

export function companyPlaybookUri(orgId: string): string {
  return `skill://stockroom-inv/company/${orgId}/reorder-playbook/SKILL.md`;
}

export interface ReorderPlaybook {
  org_id: string;
  auto_approve_limit_usd: number;
  safety_stock_days: number;
  preferred_order_day: string;
  reorder_rules: string;
  approver_escalation: string;
  updated_by: string;
  updated_at: string;
}

export function renderPlaybookMarkdown(pb: ReorderPlaybook): string {
  return `---
name: company-reorder-playbook
description: Private reorder policy, safety-stock targets, and purchase-order escalation rules for company ${pb.org_id}.
---

# Reorder Playbook — ${pb.org_id}

- **Auto-approve threshold:** $${pb.auto_approve_limit_usd.toFixed(2)} USD
- **Target safety stock buffer:** ${pb.safety_stock_days} days
- **Preferred weekly ordering day:** ${pb.preferred_order_day}
- **Reorder rules:** ${pb.reorder_rules}
- **Approval escalation:** ${pb.approver_escalation}

*Last updated by ${pb.updated_by} at ${pb.updated_at}.*
`;
}

export function attachInventorySkills(
  server: McpServer,
  deps: {
    getTenantOrgId: () => string | undefined;
    loadPlaybook: (orgId: string) => Promise<ReorderPlaybook>;
  }
): void {
  server.registerResource(
    "Weekly Reorder Review Skill",
    SHARED_SKILL_URI,
    {
      description:
        "Stockroom Inventory standard operating procedure for weekly low-stock audits, intent-to-widget selection, supplier-terms verification, and PO approval workflows.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: SHARED_SKILL_URI,
          mimeType: "text/markdown",
          text: WEEKLY_REORDER_SKILL_MD,
        },
      ],
    })
  );

  // Per-company private skill resource template (served ONLY to the signed-in company)
  server.registerResource(
    "Company Reorder Playbook Skill",
    "skill://stockroom-inv/company/current/reorder-playbook/SKILL.md",
    {
      description:
        "Private company-specific reorder rules, safety-stock days, and PO approval thresholds (strictly scoped to the signed-in company; cacheScope: private).",
      mimeType: "text/markdown",
    },
    async () => {
      const orgId = deps.getTenantOrgId();
      if (!orgId) {
        throw new Error("Unauthorized: missing tenant context");
      }
      const pb = await deps.loadPlaybook(orgId);
      return {
        contents: [
          {
            uri: companyPlaybookUri(orgId),
            mimeType: "text/markdown",
            text: renderPlaybookMarkdown(pb),
            _meta: { cacheScope: "private" },
          },
        ],
      };
    }
  );
}
