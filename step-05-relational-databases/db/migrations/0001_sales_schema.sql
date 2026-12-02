CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
    sale_id SERIAL PRIMARY KEY,
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    order_date TIMESTAMP NOT NULL,
    customer_name TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_city TEXT NOT NULL,
    product_name TEXT NOT NULL,
    category_name TEXT NOT NULL,
    unit_price NUMERIC(10, 2) NOT NULL,
    quantity INT NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
    customer_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    city TEXT NOT NULL,
    PRIMARY KEY (customer_id, org_id)
);

CREATE TABLE IF NOT EXISTS categories (
    category_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (category_id, org_id)
);

CREATE TABLE IF NOT EXISTS products (
    product_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    category_id TEXT NOT NULL,
    unit_price NUMERIC(10, 2) NOT NULL,
    PRIMARY KEY (product_id, org_id)
);

CREATE TABLE IF NOT EXISTS orders (
    order_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    customer_id TEXT NOT NULL,
    order_date TIMESTAMP NOT NULL,
    PRIMARY KEY (order_id, org_id)
);

CREATE TABLE IF NOT EXISTS order_items (
    item_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    quantity INT NOT NULL,
    unit_price NUMERIC(10, 2) NOT NULL,
    PRIMARY KEY (item_id, org_id)
);
