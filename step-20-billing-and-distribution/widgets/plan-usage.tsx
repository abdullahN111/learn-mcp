import React from "react";
import { createRoot } from "react-dom/client";
import { formatDate, useMcpApp } from "./shared";

/**
 * Stockroom Plan & Monthly Usage Widget (`ui://stockroom/plan-usage.html`).
 *
 * Strictly read-only display of the signed-in company's plan and monthly usage.
 * Per Lesson 20.15 & OpenAI Plugin Guidelines §5.1:
 * - NEVER renders a checkout form or accepts payment details inside the widget.
 * - Upgrade link opens Stripe Checkout outside the chat via `app.openLink`
 *   (and is omitted completely when `monetization_enabled === false`).
 */

interface PlanUsagePayload {
  orgId: string;
  role: string;
  can_upgrade: boolean;
  monetization_enabled: boolean;
  plan: {
    plan_id: string;
    name: string;
    monthly_price_usd: number;
    monthly_call_limit: number;
    monthly_report_limit: number;
    monthly_import_limit: number;
    max_import_rows: number;
    description: string;
  };
  status: string;
  usage: {
    month: string;
    used: number;
    limit: number;
    remaining: number;
    resets_at: string;
  };
  upgrade_url?: string | null;
  upgrade_note?: string;
}

function PlanUsageWidget() {
  const { app, data, loading, error, superseded, safeArea } = useMcpApp<PlanUsagePayload>(
    "Stockroom Plan & Usage",
    "stockroom-plan-usage-channel"
  );

  const usedPct = data
    ? Math.min(100, Math.round((data.usage.used / Math.max(1, data.usage.limit)) * 100))
    : 0;

  const handleOpenExternalUpgrade = async () => {
    if (!app || !data?.upgrade_url) return;
    try {
      await app.openLink({ url: data.upgrade_url });
    } catch {
      await app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: "Start a Stripe Checkout upgrade session for our company so I can open it outside the chat.",
          },
        ],
      });
    }
  };

  const handleRequestUpgrade = async (targetPlan: "pro" | "team") => {
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Upgrade our company plan to ${targetPlan} using Stripe Checkout outside the chat.`,
        },
      ],
    });
  };

  const shellStyle: React.CSSProperties = {
    paddingTop: Math.max(14, safeArea.top),
    paddingRight: Math.max(16, safeArea.right),
    paddingBottom: Math.max(14, safeArea.bottom),
    paddingLeft: Math.max(16, safeArea.left),
  };

  return (
    <div className={`widget-shell ${superseded ? "superseded" : ""}`} style={shellStyle}>
      <header className="widget-header">
        <div>
          <div className="widget-title-row">
            <h2>Company Plan &amp; Monthly Usage</h2>
            {data?.orgId ? <span className="badge">{data.orgId}</span> : null}
            {data?.plan?.name ? <span className="badge">{data.plan.name}</span> : null}
          </div>
          <p className="widget-subtitle">
            {data?.plan?.description || "Per-company plan limits enforced server-side on every tool call."}
          </p>
        </div>
      </header>

      {error ? <div className="alert alert-error">{error}</div> : null}

      {loading && !data ? (
        <div className="skeleton-list">
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ) : data ? (
        <>
          <section className="kpi-grid">
            <div className="kpi-card">
              <div className="kpi-label">Current Plan</div>
              <div className="kpi-value kpi-sm">{data.plan.name}</div>
              <div className="kpi-sub">
                {data.monetization_enabled
                  ? `$${data.plan.monthly_price_usd}/month · ${data.status}`
                  : `Status: ${data.status}`}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">Monthly Tool Calls ({data.usage.month})</div>
              <div className="kpi-value kpi-sm">
                {data.usage.used} / {data.usage.limit}
              </div>
              <div className="kpi-sub">
                {data.usage.remaining} remaining · resets {formatDate(data.usage.resets_at)}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">Reports &amp; Imports</div>
              <div className="kpi-value kpi-sm">
                {data.plan.monthly_report_limit} rpt / {data.plan.monthly_import_limit} imp
              </div>
              <div className="kpi-sub">Up to {data.plan.max_import_rows} CSV rows per import</div>
            </div>
          </section>

          <section className="chart-panel" aria-label="Monthly usage meter">
            <div className="bar-meta">
              <span className="bar-label">Monthly Meter Utilization</span>
              <span className="bar-val">{usedPct}% used</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill" style={{ width: `${Math.max(2, usedPct)}%` }} />
            </div>
          </section>

          {data.monetization_enabled && data.plan.plan_id !== "team" ? (
            <section className="notice">
              <div className="section-head">
                <span>
                  {data.can_upgrade
                    ? "Upgrades open Stripe Checkout outside the chat (no card details ever enter chat)."
                    : "Ask a company owner or admin to upgrade this company's plan."}
                </span>
                {data.can_upgrade ? (
                  <div className="action-group">
                    {data.upgrade_url ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={handleOpenExternalUpgrade}
                      >
                        Open Stripe Checkout ↗
                      </button>
                    ) : (
                      <>
                        {data.plan.plan_id === "free" ? (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleRequestUpgrade("pro")}
                          >
                            Upgrade to Pro ($29/mo)
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => handleRequestUpgrade("team")}
                        >
                          Upgrade to Team ($99/mo)
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<PlanUsageWidget />);
}
