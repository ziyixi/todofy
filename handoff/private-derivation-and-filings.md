# Pin private application updates and raise query predicate filter limit

Branch: feat/private-derivation-and-filings
Status: in-progress
Updated: 2026-12-12

## Done

- Updated `proto/graph/query/v1/graph_query_service.proto` `ListEntityLinksRequest.predicates` `max_items` from `15` to
  `25` (matching the 25-predicate vocabulary already accepted by the query service and personal MCP) and verified
  `//proto:check` and `//personal-mcp/...`.
- Pinned private submodule updates for the private application's derivation, verification, alignment, ingestion, and
  gateway checks (details in `private/handoff/private-derivation-and-filings.md`).

## Remaining

- Confirm green `CI gate` on this PR, merge the private PR to private `main`, update the `private/` gitlink to the
  private `main` commit, archive this handoff, merge to `main`, and verify same-SHA `CI gate`, `Private lane`, and
  `Personal cloud reconcile`.
