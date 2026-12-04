import { Pool } from "@neondatabase/serverless";
import dotenv from "dotenv";
import path from "node:path";

dotenv.config({ path: path.join(process.cwd(), ".dev.vars") });

const rawUrl = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || "";
const connectionString = rawUrl.replace("&channel_binding=require", "");

if (!connectionString) {
  console.error("No DATABASE_URL found in .dev.vars");
  process.exit(1);
}

// Idempotent demo sales data so OrdersTable, SalesChart, and OrderForm have rich multi-month data per tenant
const TENANT_SEED = [
  {
    orgId: "org_acme",
    customers: [
      { id: "cust_acme_northwind", name: "Northwind Traders", email: "orders@northwind.example", city: "Chicago" },
      { id: "cust_acme_ridgeway", name: "Ridgeway Hardware", email: "ap@ridgeway.example", city: "Denver" },
      { id: "cust_acme_harbor", name: "Harbor Office Co.", email: "buying@harboroffice.example", city: "Seattle" },
    ],
    orders: [
      {
        id: "ord_acme_2026_01",
        customerId: "cust_acme_northwind",
        date: "2026-01-18T11:00:00Z",
        items: [
          { id: "item_acme_101", productId: "prod_headphones", qty: 4, price: 149.99 },
          { id: "item_acme_102", productId: "prod_mouse", qty: 10, price: 29.99 },
        ],
      },
      {
        id: "ord_acme_2026_02",
        customerId: "cust_acme_ridgeway",
        date: "2026-02-14T15:20:00Z",
        items: [
          { id: "item_acme_201", productId: "prod_keyboard", qty: 8, price: 89.99 },
          { id: "item_acme_202", productId: "prod_mouse", qty: 6, price: 29.99 },
        ],
      },
      {
        id: "ord_acme_2026_03",
        customerId: "cust_acme_harbor",
        date: "2026-03-22T09:45:00Z",
        items: [
          { id: "item_acme_301", productId: "prod_headphones", qty: 6, price: 149.99 },
          { id: "item_acme_302", productId: "prod_keyboard", qty: 5, price: 89.99 },
        ],
      },
    ],
  },
  {
    orgId: "org_enterprise",
    customers: [
      { id: "cust_ent_apex", name: "Apex Logistics Ltd.", email: "procurement@apex.example", city: "New York" },
      { id: "cust_ent_meridian", name: "Meridian Retail Group", email: "supply@meridian.example", city: "Austin" },
    ],
    orders: [
      {
        id: "ord_ent_2026_02",
        customerId: "cust_ent_apex",
        date: "2026-02-10T14:00:00Z",
        items: [
          { id: "item_ent_101", productId: "prod_headphones", qty: 20, price: 149.99 },
          { id: "item_ent_102", productId: "prod_keyboard", qty: 15, price: 89.99 },
        ],
      },
      {
        id: "ord_ent_2026_03",
        customerId: "cust_ent_meridian",
        date: "2026-03-19T16:30:00Z",
        items: [
          { id: "item_ent_201", productId: "prod_mouse", qty: 50, price: 29.99 },
          { id: "item_ent_202", productId: "prod_headphones", qty: 12, price: 149.99 },
        ],
      },
    ],
  },
];

async function run() {
  const pool = new Pool({ connectionString });
  const client = await pool.connect();
  try {
    for (const tenant of TENANT_SEED) {
      await client.query("BEGIN;");
      await client.query("SELECT set_config('app.tenant_id', $1, true);", [tenant.orgId]);

      for (const c of tenant.customers) {
        await client.query(
          `INSERT INTO customers (customer_id, org_id, name, email, city)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (customer_id, org_id) DO NOTHING;`,
          [c.id, tenant.orgId, c.name, c.email, c.city]
        );
      }

      for (const o of tenant.orders) {
        await client.query(
          `INSERT INTO orders (order_id, org_id, customer_id, order_date)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (order_id, org_id) DO NOTHING;`,
          [o.id, tenant.orgId, o.customerId, o.date]
        );
        for (const it of o.items) {
          await client.query(
            `INSERT INTO order_items (item_id, org_id, order_id, product_id, quantity, unit_price)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (item_id, org_id) DO NOTHING;`,
            [it.id, tenant.orgId, o.id, it.productId, it.qty, it.price]
          );
        }
      }

      await client.query("COMMIT;");
      console.log(`Seeded demo sales data for ${tenant.orgId}`);
    }
  } catch (err) {
    try {
      await client.query("ROLLBACK;");
    } catch {}
    console.error("Demo seeding failed:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
