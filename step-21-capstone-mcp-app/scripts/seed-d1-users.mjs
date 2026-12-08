#!/usr/bin/env node
/**
 * Seeds verified Better Auth email+password demo accounts into a deployed Worker's
 * dedicated D1 auth database via real POST /api/auth/sign-up/email, then links each
 * user to their organization & role in D1 `organization` and `member`.
 *
 * Usage: node scripts/seed-d1-users.mjs <BASE_ORIGIN> <D1_DATABASE_NAME>
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const baseOrigin = (process.argv[2] || "https://learn-mcp-step-21.abddev.workers.dev").replace(/\/+$/, "");
const dbName = process.argv[3] || "learn-mcp-step-21-auth";

const DEMO_USERS = [
  { name: "Alice Manager", email: "alice@acme.example.com", password: "StockroomAcme2026!", orgId: "org_acme", orgName: "Acme Distribution", role: "admin" },
  { name: "Bob Clerk", email: "bob@acme.example.com", password: "StockroomBob2026!", orgId: "org_acme", orgName: "Acme Distribution", role: "staff" },
  { name: "Vera Auditor", email: "viewer@acme.example.com", password: "StockroomView2026!", orgId: "org_acme", orgName: "Acme Distribution", role: "viewer" },
  { name: "Elena VP Ops", email: "ceo@enterprise.example.com", password: "StockroomEnt2026!", orgId: "org_enterprise", orgName: "Enterprise Supply Co", role: "admin" },
];

async function ensureUser(u) {
  // Try sign-up first; if user already exists, sign in to get their real Better Auth user ID
  let res = await fetch(`${baseOrigin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseOrigin },
    body: JSON.stringify({ name: u.name, email: u.email, password: u.password }),
  });
  let data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.user?.id) {
    res = await fetch(`${baseOrigin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseOrigin },
      body: JSON.stringify({ email: u.email, password: u.password }),
    });
    data = await res.json().catch(() => ({}));
  }
  if (!data?.user?.id) {
    throw new Error(`Could not seed/sign-in ${u.email}: HTTP ${res.status} ${JSON.stringify(data)}`);
  }
  console.log(`Verified Better Auth user ${u.email} -> id=${data.user.id}`);
  return data.user.id;
}

async function main() {
  const now = new Date().toISOString();
  const sqlParts = [
    `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org_acme', 'Acme Distribution', 'acme-distribution', '${now}');`,
    `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org_enterprise', 'Enterprise Supply Co', 'enterprise-supply', '${now}');`,
  ];

  for (const u of DEMO_USERS) {
    const userId = await ensureUser(u);
    const memId = `mem_${u.orgId}_${u.role}_${userId.slice(0, 8)}`;
    sqlParts.push(`DELETE FROM member WHERE userId = '${userId}' AND organizationId = '${u.orgId}';`);
    sqlParts.push(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('${memId}', '${u.orgId}', '${userId}', '${u.role}', '${now}');`
    );
  }

  const sql = sqlParts.join("\n");
  const tmpSql = path.join(os.tmpdir(), `seed-${dbName}-${Date.now()}.sql`);
  fs.writeFileSync(tmpSql, sql, "utf8");
  console.log(`Linking Better Auth memberships in D1 '${dbName}'...`);
  try {
    execFileSync(
      "npx",
      ["wrangler", "d1", "execute", dbName, "--remote", `--file=${tmpSql}`],
      { stdio: "inherit", shell: process.platform === "win32" }
    );
  } finally {
    fs.rmSync(tmpSql, { force: true });
  }
  console.log("Demo users seeded cleanly with real Better Auth password hashes.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
