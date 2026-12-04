import { Pool } from "@neondatabase/serverless";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";

dotenv.config({ path: path.join(process.cwd(), ".dev.vars") });

const connectionString = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;

if (!connectionString) {
  console.error("No DATABASE_URL found in .dev.vars");
  process.exit(1);
}

// Deterministic 1024-dim vector generator for seeding
function generateEmbedding(text) {
  const vec = new Array(1024).fill(0.01);
  for (let i = 0; i < text.length; i++) {
    vec[i % 1024] += text.charCodeAt(i) / 10000;
  }
  // Normalize vector to unit length (good practice for cosine distance)
  const norm = Math.sqrt(vec.reduce((sum, val) => sum + val * val, 0));
  return vec.map(val => val / (norm || 1));
}

async function run() {
  const pool = new Pool({ connectionString });
  const client = await pool.connect();

  try {
    console.log("Connected to Neon Postgres...");

    // 1. Enable pgvector extension
    await client.query("CREATE EXTENSION IF NOT EXISTS vector;");
    console.log("pgvector extension enabled.");

    // 2. Add description and description_embedding to products if missing
    await client.query(`
      ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);
    `);
    console.log("Products table updated with description and description_embedding.");

    // 3. Create policy_passages table with org_id and RLS
    await client.query(`
      CREATE TABLE IF NOT EXISTS policy_passages (
        id SERIAL PRIMARY KEY,
        org_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        line INT NOT NULL,
        content TEXT NOT NULL,
        embedding vector(1024)
      );
      ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_policy ON policy_passages;
      CREATE POLICY tenant_isolation_policy ON policy_passages
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
      ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
    `);
    console.log("policy_passages table created with RLS.");

    // 4. Seed products for org_acme and org_enterprise
    const orgs = ["org_acme", "org_enterprise"];
    const productsToSeed = [
      { id: "prod_mouse", name: "Wireless Mouse", price: 29.99, desc: "Ergonomic wireless optical mouse with USB receiver." },
      { id: "prod_headphones", name: "Noise-Canceling Headphones", price: 149.99, desc: "Active noise-canceling over-ear bluetooth headphones for cold storage or quiet office." },
      { id: "prod_keyboard", name: "Mechanical Keyboard", price: 89.99, desc: "RGB backlit mechanical keyboard with tactile switches." },
    ];

    for (const orgId of orgs) {
      // Ensure a category exists first
      await client.query(
        "INSERT INTO categories (category_id, org_id, name) VALUES ($1, $2, $3) ON CONFLICT (category_id, org_id) DO NOTHING;",
        ["cat_default", orgId, "General"]
      );

      for (const p of productsToSeed) {
        const emb = generateEmbedding(p.desc);
        const vecLit = `[${emb.join(",")}]`;
        await client.query(
          `INSERT INTO products (product_id, org_id, name, category_id, unit_price, description, description_embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
           ON CONFLICT (product_id, org_id) DO UPDATE SET description = EXCLUDED.description, description_embedding = EXCLUDED.description_embedding;`,
          [p.id, orgId, p.name, "cat_default", p.price, p.desc, vecLit]
        );
      }
      console.log(`Seeded 3 products with embeddings for org: ${orgId}`);

      // Seed sample policy passage
      const policyText = "Returns are accepted within 30 days of purchase for unopened items in original packaging.";
      const policyEmb = generateEmbedding(policyText);
      const policyVecLit = `[${policyEmb.join(",")}]`;
      await client.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector);`,
        [orgId, "returns_policy", 1, policyText, policyVecLit]
      );
      console.log(`Seeded sample policy passage for org: ${orgId}`);
    }

    console.log("Neon database successfully seeded with pgvector data!");
  } catch (err) {
    console.error("Seeding failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
