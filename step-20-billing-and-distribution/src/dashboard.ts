/**
 * Pure Generative UI Dashboard Helpers (`src/dashboard.ts`).
 *
 * Keeps intent-to-panel resolution, period date windows, deterministic linear
 * trend forecasting, and KPI assembly cleanly separated from Neon SQL and MCP
 * transport plumbing.
 */

export type DashboardIntent =
  | "executive_overview"
  | "quarterly_performance"
  | "sales_forecast"
  | "customer_deep_dive"
  | "product_performance"
  | "operations_pulse"
  | "policy_and_sales_review";

export type DashboardPanel =
  | "kpi"
  | "chart"
  | "orders"
  | "insights"
  | "ops"
  | "forecast";

export type DashboardPeriod =
  | "all"
  | "this_year"
  | "this_quarter"
  | "last_quarter"
  | "last_30_days";

export type DashboardDimension = "month" | "product" | "customer";

export interface MonthlyPoint {
  month: string; // YYYY-MM
  revenue: number;
  orders: number;
}

export interface ForecastProjection {
  month: string;
  projected_revenue: number;
  low_estimate: number;
  high_estimate: number;
}

export interface ForecastResult {
  growth_rate_pct: number;
  method_note: string;
  projections: ForecastProjection[];
}

export function defaultPanelsForIntent(intent: DashboardIntent): DashboardPanel[] {
  switch (intent) {
    case "executive_overview":
      return ["kpi", "chart", "orders", "ops"];
    case "quarterly_performance":
      return ["kpi", "chart", "orders"];
    case "sales_forecast":
      return ["kpi", "forecast", "chart"];
    case "customer_deep_dive":
      return ["kpi", "chart", "orders"];
    case "product_performance":
      return ["kpi", "chart", "insights"];
    case "operations_pulse":
      return ["kpi", "ops", "orders"];
    case "policy_and_sales_review":
      return ["kpi", "chart", "insights", "orders"];
  }
}

export function defaultDimensionForIntent(intent: DashboardIntent): DashboardDimension {
  switch (intent) {
    case "customer_deep_dive":
      return "customer";
    case "product_performance":
      return "product";
    default:
      return "month";
  }
}

export function dashboardMetadataForIntent(
  intent: DashboardIntent,
  period: DashboardPeriod
): { title: string; subtitle: string } {
  const periodLabel: Record<DashboardPeriod, string> = {
    all: "All Time",
    this_year: "This Year",
    this_quarter: "This Quarter",
    last_quarter: "Last Quarter",
    last_30_days: "Last 30 Days",
  };
  const label = periodLabel[period];
  switch (intent) {
    case "executive_overview":
      return {
        title: "Executive Sales Overview",
        subtitle: `Live Neon KPIs, revenue trends, recent orders, and operations pulse (${label}).`,
      };
    case "quarterly_performance":
      return {
        title: "Quarterly Sales Performance",
        subtitle: `Period revenue breakdown and order detail (${label}).`,
      };
    case "sales_forecast":
      return {
        title: "Sales Forecast & Trend Projection",
        subtitle: `3-month forward revenue forecast based on historical monthly sales (${label}).`,
      };
    case "customer_deep_dive":
      return {
        title: "Customer Revenue Deep Dive",
        subtitle: `Top accounts by revenue and matching recent orders (${label}).`,
      };
    case "product_performance":
      return {
        title: "Product Performance & Catalog Insights",
        subtitle: `Top-selling products paired with pgvector catalog context (${label}).`,
      };
    case "operations_pulse":
      return {
        title: "Live Operations Pulse",
        subtitle: `Active draft order, Workflow reports, domain events, and latest orders (${label}).`,
      };
    case "policy_and_sales_review":
      return {
        title: "Sales & Policy Review Workspace",
        subtitle: `Live Neon revenue combined with cited company policy passages (${label}).`,
      };
  }
}

/**
 * Computes optional UTC start/end ISO timestamps for the requested period.
 */
export function resolvePeriodWindow(
  period: DashboardPeriod,
  now = new Date()
): { startIso: string | null; endIso: string | null } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth(); // 0-11
  const currentQ = Math.floor(month / 3);

  if (period === "all") {
    return { startIso: null, endIso: null };
  }
  if (period === "this_year") {
    return {
      startIso: new Date(Date.UTC(year, 0, 1)).toISOString(),
      endIso: new Date(Date.UTC(year + 1, 0, 1)).toISOString(),
    };
  }
  if (period === "this_quarter") {
    return {
      startIso: new Date(Date.UTC(year, currentQ * 3, 1)).toISOString(),
      endIso: new Date(Date.UTC(year, currentQ * 3 + 3, 1)).toISOString(),
    };
  }
  if (period === "last_quarter") {
    const startMonth = currentQ * 3 - 3;
    return {
      startIso: new Date(Date.UTC(year, startMonth, 1)).toISOString(),
      endIso: new Date(Date.UTC(year, startMonth + 3, 1)).toISOString(),
    };
  }
  // last_30_days
  const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  return { startIso: start.toISOString(), endIso: now.toISOString() };
}

function nextMonthLabel(yyyyMm: string, offsetMonths: number): string {
  const match = /^(\d{4})-(\d{2})$/.exec(yyyyMm);
  if (!match) {
    const d = new Date();
    d.setUTCMonth(d.getUTCMonth() + offsetMonths);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  }
  const baseYear = Number(match[1]);
  const baseMonth = Number(match[2]) - 1;
  const target = new Date(Date.UTC(baseYear, baseMonth + offsetMonths, 1));
  return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Deterministic 3-month linear-trend + dampened-growth forecast from monthly Neon totals.
 * Never invents numbers when history is empty.
 */
export function computeSalesForecast(
  monthlySeries: MonthlyPoint[],
  horizonMonths = 3
): ForecastResult {
  const sorted = [...monthlySeries]
    .filter((m) => m.month && Number.isFinite(m.revenue))
    .sort((a, b) => a.month.localeCompare(b.month));

  if (sorted.length === 0) {
    return {
      growth_rate_pct: 0,
      method_note: "No historical monthly orders found for this company yet.",
      projections: [],
    };
  }

  const lastMonth = sorted[sorted.length - 1].month;
  const revenues = sorted.map((s) => s.revenue);
  const avg = revenues.reduce((sum, v) => sum + v, 0) / revenues.length;

  let slope = 0;
  let growthPct = 0;

  if (sorted.length >= 2) {
    // Ordinary least squares slope over index 0..n-1
    const n = revenues.length;
    const meanX = (n - 1) / 2;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (i - meanX) * (revenues[i] - avg);
      den += (i - meanX) * (i - meanX);
    }
    slope = den > 0 ? num / den : 0;
    const base = Math.max(1, revenues[revenues.length - 1]);
    // Clamp extreme single-period volatility to [-25%, +35%] per month for realistic SMB guidance
    const rawPct = (slope / base) * 100;
    growthPct = Math.max(-25, Math.min(35, rawPct));
  }

  const anchor = revenues[revenues.length - 1];
  const projections: ForecastProjection[] = [];
  for (let h = 1; h <= horizonMonths; h++) {
    const projected = Math.max(0, anchor * Math.pow(1 + growthPct / 100, h));
    const band = 0.12 + h * 0.03; // ±15%, ±18%, ±21% confidence cone
    projections.push({
      month: nextMonthLabel(lastMonth, h),
      projected_revenue: Number(projected.toFixed(2)),
      low_estimate: Number(Math.max(0, projected * (1 - band)).toFixed(2)),
      high_estimate: Number((projected * (1 + band)).toFixed(2)),
    });
  }

  return {
    growth_rate_pct: Number(growthPct.toFixed(1)),
    method_note:
      sorted.length >= 2
        ? `Dampened linear trend over ${sorted.length} active month(s) (baseline ${lastMonth}: $${anchor.toFixed(
            2
          )}).`
        : `Single-month baseline projection from ${lastMonth} ($${anchor.toFixed(2)}); add more months for trend slope.`,
    projections,
  };
}
