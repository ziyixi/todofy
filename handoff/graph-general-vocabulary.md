# Widen the link graph's query vocabulary beyond companies

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-11

Owner decision 2026-12-11: the link graph covers people in public roles, organizations of every kind, products,
technologies, places and events, not only companies.

## Done

- `proto/graph/query/v1/graph_query_service.proto`: `NODE_KIND_TECHNOLOGY` (8), `NODE_KIND_PLACE` (9) and ten general
  predicates, `PREDICATE_ACQUIRES` (16) to `PREDICATE_OPERATES_IN` (25), each with its meaning.
- `personal-mcp/worker/src/graph.ts`: the graph tools accept the new kinds and predicates; `graph_resolve` names them;
  `graph_links` takes up to one entry per predicate. Test in `personal-mcp/worker/test/graph.test.ts`.
- `private` points at the private branch commit that teaches the private application the same vocabulary (its own
  handoff has the details).

## Remaining

- Merge the private PR, re-pin its merge commit on the private main, merge this PR.
- Release the private application through its own dispatch after its current long run ends (a private follow-up).

## Merge order

The private PR first, then this one. Another branch also moves the `private` gitlink; whichever merges second pins a
private main commit that contains both.

## Evidence

- Private plain runs: engine 252 OK, gateway node tests 60 pass.

## After release

- `graph_resolve` with `node_kind: technology` and `graph_links` with `predicates: ["acquires"]` answer without
  `INVALID_INPUT`.
