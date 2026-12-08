#!/usr/bin/env node
/**
 * Ensures a least-privilege NOBYPASSRLS Postgres role (`stockroom_app`) exists in Neon
 * so forced Row-Level Security is genuinely enforced at the database layer (never using
 * `neondb_owner` which has BYPASSRLS).
 *
 * Updates local git-ignored `.dev.vars` `DATABASE_URL` to use `stockroom_app` while keeping
 * `DIRECT_DATABASE_URL` as the owner DDL migration role. Never prints passwords.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

const varsPath = path.resolve(process.cwd(), ".dev.vars");
const rawVars = fs.readFileSync(varsPath, "utf8");
const map = {};
for (const line of rawVars.split(/\r?\n/)) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const eq = t.indexOf("=");
  if (eq > 0) map[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
}

const ownerUrl = (map.DIRECT_DATABASE_URL || map.DATABASE_URL || "").replace("&channel_binding=require", "");
if (!ownerUrl) {
  console.error("Missing DIRECT_DATABASE_URL in .dev.vars");
  process.exit(1);
}

async function main() {
  const ownerPool = new Pool({ connectionString: ownerUrl });
  const appPassword = crypto.randomBytes(24).toString("hex");
  try {
    const check = await ownerPool.query(
      "SELECT current_user, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypassrls;"
    );
    console.log("Migration role:", check.rows[0]);

    await ownerPool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
          CREATE ROLE stockroom_app LOGIN PASSWORD '${appPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        ELSE
          ALTER ROLE stockroom_app WITH LOGIN PASSWORD '${appPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END $$;
    `);
    await ownerPool.query("GRANT USAGE ON SCHEMA public TO stockroom_app;");
    await ownerPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO stockroom_app;");
    await ownerPool.query("GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;");
    await ownerPool.query("GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO stockroom_app;");
    await ownerPool.query("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_app;");
  } finally {
    await ownerPool.end();
  }

  // Construct runtime URL using stockroom_app + Neon pooler host from existing DATABASE_URL (or owner host)
  const baseRuntime = new URL((map.DATABASE_URL || ownerUrl).replace("&channel_binding=require", ""));
  baseRuntime.username = "stockroom_app";
  baseRuntime.password = appPassword;
  baseRuntime.searchParams.delete("channel_binding");
  const appUrl = baseRuntime.toString();

  // Verify stockroom_app actually connects with rolbypassrls = false!
  const appPool = new Pool({ connectionString: appUrl });
  try {
    const verify = await appPool.query(
      "SELECT current_user, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypassrls;"
    );
    console.log("Verified runtime role:", verify.rows[0]);
    if (verify.rows[0].bypassrls !== false) {
      throw new Error("Expected rolbypassrls=false for stockroom_app!");
    }
  } finally {
    await appPool.end();
  }

  // Update DATABASE_URL in local git-ignored .dev.vars
  const updated = rawVars.replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=${appUrl}`);
  fs.writeFileSync(varsPath, updated, "utf8");
  console.log("Updated local .dev.vars DATABASE_URL to use NOBYPASSRLS role 'stockroom_app'.");
}

main().catch((err) => {
  console.error("Failed:", err.message);
  process.exit(1);
});
