# Pin private application updates and raise query predicate filter limit

Branch: feat/private-derivation-and-filings
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Updated `proto/graph/query/v1/graph_query_service.proto` `ListEntityLinksRequest.predicates` `max_items` from `15` to
  `25` (matching the 25-predicate vocabulary already accepted by the query service and personal MCP) and verified
  `//proto:check` and `//personal-mcp/...`.
- Pinned private submodule updates on private `main` for the private application's derivation, verification, alignment,
  ingestion, and gateway checks (details in `private/docs/history/handoff/2026-12-12-private-derivation-and-filings.md`).
- Verified locally and in Linux CI across public checks and all private Bazel shards before merging.
