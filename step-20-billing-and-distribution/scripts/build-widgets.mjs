import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const widgetsOutFile = path.join(rootDir, "src", "widgets", "generated.ts");
const skillsOutFile = path.join(rootDir, "src", "skills", "generated.ts");

const WIDGETS = [
  { exportName: "ORDERS_TABLE_HTML", title: "Stockroom Orders", entry: "widgets/orders-table.tsx" },
  { exportName: "SALES_CHART_HTML", title: "Stockroom Sales Chart", entry: "widgets/sales-chart.tsx" },
  { exportName: "ORDER_FORM_HTML", title: "Stockroom Order Form", entry: "widgets/order-form.tsx" },
  { exportName: "TASK_STATUS_HTML", title: "Stockroom Task Status", entry: "widgets/task-status.tsx" },
  { exportName: "SALES_DASHBOARD_HTML", title: "Stockroom Sales Dashboard", entry: "widgets/sales-dashboard.tsx" },
  { exportName: "PLAN_USAGE_HTML", title: "Stockroom Plan & Usage", entry: "widgets/plan-usage.tsx" },
];

const SHARED_CSS = `
:root {
  color-scheme: light dark;
  --ink: var(--color-text-primary, #111827);
  --sub: var(--color-text-secondary, #6b7280);
  --bg: var(--color-background-primary, #ffffff);
  --bg-subtle: var(--color-background-secondary, #f8fafc);
  --line: var(--color-border-primary, var(--color-border-default, #e5e7eb));
  --accent: var(--color-accent-primary, #2563eb);
  --accent-hover: #1d4ed8;
  --accent-soft: rgba(37, 99, 235, 0.1);
  --danger-bg: #fef2f2;
  --danger-ink: #b91c1c;
  --danger-line: #fecaca;
  --success-bg: #f0fdf4;
  --success-ink: #166534;
  --success-line: #bbf7d0;
  --radius: var(--border-radius-md, 10px);
}
:root.dark {
  --ink: var(--color-text-primary, #f3f4f6);
  --sub: var(--color-text-secondary, #9ca3af);
  --bg: var(--color-background-primary, #18181b);
  --bg-subtle: var(--color-background-secondary, #27272a);
  --line: var(--color-border-primary, var(--color-border-default, #3f3f46));
  --accent: var(--color-accent-primary, #60a5fa);
  --accent-hover: #3b82f6;
  --accent-soft: rgba(96, 165, 250, 0.16);
  --danger-bg: rgba(185, 28, 28, 0.18);
  --danger-ink: #fca5a5;
  --danger-line: rgba(248, 113, 113, 0.35);
  --success-bg: rgba(22, 101, 52, 0.18);
  --success-ink: #86efac;
  --success-line: rgba(74, 222, 128, 0.35);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--ink);
  font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.widget-shell { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
.widget-shell.superseded { opacity: 0.48; pointer-events: none; }
.widget-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 10px; }
.widget-title-row { display: flex; align-items: center; gap: 8px; }
h2 { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
.widget-subtitle { margin: 2px 0 0; font-size: 12.5px; color: var(--sub); }
.badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.action-group { display: flex; gap: 8px; flex-wrap: wrap; }
.toolbar { display: flex; gap: 8px; }
.input { width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); font: inherit; outline: none; }
.input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
.btn { border: 1px solid transparent; border-radius: 8px; padding: 7px 12px; font: inherit; font-weight: 600; font-size: 13px; cursor: pointer; transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-sm { padding: 5px 9px; font-size: 12px; }
.btn-primary { background: var(--accent); color: #ffffff; }
.btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
.btn-secondary { background: var(--bg-subtle); color: var(--ink); border-color: var(--line); }
.btn-secondary:hover:not(:disabled) { border-color: var(--accent); }
.btn-ghost { background: transparent; color: var(--accent); }
.btn-ghost:hover:not(:disabled) { background: var(--accent-soft); }
.table-wrap { width: 100%; overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
thead th { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--line); background: var(--bg-subtle); color: var(--sub); font-weight: 600; white-space: nowrap; }
tbody td { padding: 9px 10px; border-bottom: 1px solid var(--line); vertical-align: middle; }
tbody tr:last-child td { border-bottom: none; }
tbody tr:hover { background: var(--bg-subtle); }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
.strong { font-weight: 650; }
.primary-cell { font-weight: 500; }
.sub-cell { color: var(--sub); font-size: 11.5px; }
.sort-btn { background: none; border: none; padding: 0; color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
.segmented { display: inline-flex; padding: 3px; border-radius: 9px; background: var(--bg-subtle); border: 1px solid var(--line); gap: 2px; }
.seg-btn { border: none; background: transparent; color: var(--sub); padding: 5px 10px; border-radius: 6px; font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; }
.seg-btn.active { background: var(--bg); color: var(--ink); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; }
.kpi-card { padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
.kpi-label { font-size: 11.5px; color: var(--sub); text-transform: uppercase; letter-spacing: 0.03em; font-weight: 600; }
.kpi-value { font-size: 19px; font-weight: 700; margin-top: 3px; font-variant-numeric: tabular-nums; }
.kpi-value.kpi-sm { font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kpi-sub { font-size: 12px; color: var(--sub); margin-top: 2px; }
.chart-panel { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
.bar-row { display: flex; flex-direction: column; gap: 5px; width: 100%; text-align: left; background: transparent; border: 1px solid transparent; border-radius: 8px; padding: 6px 8px; cursor: pointer; color: inherit; font: inherit; }
.bar-row:hover, .bar-row.selected { background: var(--bg-subtle); border-color: var(--line); }
.bar-row.selected { border-color: var(--accent); }
.bar-meta { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }
.bar-label { font-weight: 600; }
.bar-val { color: var(--sub); font-variant-numeric: tabular-nums; }
.bar-track { width: 100%; height: 10px; border-radius: 999px; background: var(--bg-subtle); overflow: hidden; }
.bar-fill { height: 100%; border-radius: 999px; background: var(--accent); transition: width 0.25s ease; }
.order-form { display: flex; flex-direction: column; gap: 14px; }
.form-field, .form-section { display: flex; flex-direction: column; gap: 6px; }
label { font-size: 12.5px; font-weight: 600; color: var(--sub); }
.section-head { display: flex; justify-content: space-between; align-items: center; }
.line-items { display: flex; flex-direction: column; gap: 8px; }
.line-item-row { display: grid; grid-template-columns: minmax(140px, 1fr) 70px 92px 86px 32px; gap: 8px; align-items: center; }
.line-subtotal { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; font-size: 13px; }
.total-figure { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; }
.footer-bar { display: flex; justify-content: flex-end; align-items: center; gap: 10px; padding-top: 4px; }
.footer-bar.spread { justify-content: space-between; }
.alert { padding: 9px 12px; border-radius: 8px; font-size: 13px; border: 1px solid transparent; }
.alert-error { background: var(--danger-bg); color: var(--danger-ink); border-color: var(--danger-line); }
.notice { padding: 8px 10px; border-radius: 8px; font-size: 12.5px; background: var(--bg-subtle); border: 1px solid var(--line); color: var(--sub); }
.success-card { padding: 14px; border-radius: var(--radius); background: var(--success-bg); border: 1px solid var(--success-line); color: var(--success-ink); }
.success-title { font-weight: 700; font-size: 15px; margin-bottom: 4px; }
.empty-state { padding: 24px 16px; text-align: center; color: var(--sub); border: 1px dashed var(--line); border-radius: var(--radius); }
.skeleton-list { display: flex; flex-direction: column; gap: 8px; }
.skeleton-row { height: 36px; border-radius: 8px; background: var(--bg-subtle); }
@media (max-width: 520px) {
  .line-item-row { grid-template-columns: 1fr 64px 80px; }
  .line-subtotal { grid-column: 1 / 3; text-align: left; }
}
`;

function buildHtml(title, jsBundle) {
  const safeJs = jsBundle.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>${title}</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div id="root"></div>
<script type="module">${safeJs}</script>
</body>
</html>`;
}

async function run() {
  const exportsLines = [
    "// AUTO-GENERATED by scripts/build-widgets.mjs — do not edit by hand.",
    "",
  ];

  for (const widget of WIDGETS) {
    const result = await esbuild.build({
      entryPoints: [path.join(rootDir, widget.entry)],
      bundle: true,
      minify: true,
      format: "esm",
      platform: "browser",
      target: ["es2022"],
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      write: false,
    });

    const js = result.outputFiles[0].text;
    const html = buildHtml(widget.title, js);
    exportsLines.push(`export const ${widget.exportName} = ${JSON.stringify(html)};`);
    console.log(`Built ${widget.exportName} (${(html.length / 1024).toFixed(1)} KB)`);
  }

  fs.mkdirSync(path.dirname(widgetsOutFile), { recursive: true });
  fs.writeFileSync(widgetsOutFile, exportsLines.join("\n") + "\n", "utf8");
  console.log(`Wrote ${path.relative(rootDir, widgetsOutFile)}`);

  // Compile versioned shared skill markdown into a Worker-safe TS module
  const monthlySkillPath = path.join(rootDir, "skills", "monthly-sales-review", "SKILL.md");
  const monthlySkillMd = fs.readFileSync(monthlySkillPath, "utf8");
  const skillModule = [
    "// AUTO-GENERATED from skills/monthly-sales-review/SKILL.md — do not edit by hand.",
    `export const MONTHLY_SALES_REVIEW_MD = ${JSON.stringify(monthlySkillMd)};`,
    "",
  ].join("\n");

  fs.mkdirSync(path.dirname(skillsOutFile), { recursive: true });
  fs.writeFileSync(skillsOutFile, skillModule, "utf8");
  console.log(`Wrote ${path.relative(rootDir, skillsOutFile)} (${monthlySkillMd.length} chars)`);
}

run().catch((err) => {
  console.error("Asset build failed:", err);
  process.exit(1);
});
