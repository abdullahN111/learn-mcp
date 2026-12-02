import { Pool } from "@neondatabase/serverless";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), ".dev.vars") });

const connectionString = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;

if (!connectionString) {
  console.error("Error: DIRECT_DATABASE_URL or DATABASE_URL not found in environment or .dev.vars");
  process.exit(1);
}

async function runMigration() {
  const pool = new Pool({ connectionString });
  const client = await pool.connect();
  try {
    console.log("Connected to Neon Postgres...");
    const sqlPath = path.resolve(process.cwd(), "db/migrations/0001_sales_schema.sql");
    const sql = fs.readFileSync(sqlPath, "utf8");

    console.log("Executing migration 0001_sales_schema.sql...");
    await client.query(sql);
    console.log("Migration applied successfully to Neon!");
  } catch (error) {
    console.error("Migration failed:", error);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

runMigration();
