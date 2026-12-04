Done when pgvector extension, passages and embeddings, Workers AI `bge-m3` integration, semantic search tools (search_sales_policy, find_products, add_policy_document) with citations and abstention are fully tested and operational.

# Step 08 Notes: Search by Meaning with pgvector

## What We Built
- **pgvector & Passages**: Stored sales policy passages with 1,024-dimension vector embeddings (`vector(1024)`) in Neon under forced row-level security.
- **Workers AI Integration**: Integrated `@cf/baai/bge-m3` via the `AI` binding (with deterministic test embedder fallback for unit tests).
- **Cited & Abstained Search**: Implemented `search_sales_policy` and `find_products` with similarity thresholds and abstention handling.
- **Retrieval Evaluation**: Created `evals/retrieval.json` question set.

## Reflection
- **What I learned**: How to implement semantic search by meaning inside Postgres using pgvector while strictly preserving multi-tenant row-level security.
- **What was hard**: Ensuring vector dimensions match between embeddings models and database columns (1024 dimensions for `bge-m3`).
- **What I will learn next on my own**: Optimizing HNSW vector indexes for large-scale document corpuses.
