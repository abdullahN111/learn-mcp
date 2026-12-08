#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import pg from "pg";

function loadDirectUrl() {
  if (process.env.DIRECT_DATABASE_URL) return process.env.DIRECT_DATABASE_URL.trim();
  const devVars = path.resolve(process.cwd(), ".dev.vars");
  if (fs.existsSync(devVars)) {
    const m = fs.readFileSync(devVars, "utf8").match(/^DIRECT_DATABASE_URL=(.+)$/m);
    if (m) return m[1].trim().replace(/^["']|["']$/g, "");
  }
  throw new Error("DIRECT_DATABASE_URL is required (env var or git-ignored .dev.vars) to run migrations.");
}

const sql = fs.readFileSync(path.resolve(process.cwd(), "migrations/002_rls.sql"), "utf8");
const client = new pg.Client({ connectionString: loadDirectUrl() });
await client.connect();
try {
  await client.query(sql);
  console.log("Applied Step 07 forced RLS migration (migrations/002_rls.sql).");
} finally {
  await client.end();
}
