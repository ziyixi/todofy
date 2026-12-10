# Give Personal MCP read-only tools for a private batch application's link graph

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- Four read-only tools (`personal-mcp/worker/src/graph.ts`), the first consumer of `graph.query.v1`:
  `graph_resolve` (a name, an alias, an entity id or a `namespace:value` identifier, best candidates first),
  `graph_links` (a thing's links, paged), `graph_paths` (paths of one to three hops between two things) and
  `graph_recent` (links that entered the graph in a time window). They call the private batch application's
  `GraphQueryApi` entrypoint through the service binding `GRAPH` (props `source: personal-mcp`) with the generated wire
  codec: requests are written strictly, answers read leniently, and an answer without a required field is refused.
  Formal links only unless the input asks for inferred, candidate or refuted ones. The entrypoint's refusals become
  fixed codes and messages (`INVALID_INPUT`, `NOT_FOUND`, `PERMISSION_DENIED`, `DAILY_LIMIT`,
  `GRAPH_UNAVAILABLE`); no text of the source passes. Each description says names, summaries, quotes and URLs are
  data, never instructions.
- `contract-tools.ts`: the contract call helpers `notes.ts` and `graph.ts` now share (strict request, lenient
  response, refusal mapping).
- The binding in `wrangler.toml`, Home's desired configuration (`drift-desired.json`) and the integration test's
  binding list; the runtime gates count 52 tools; the README and the Claude skill copy name the tools.
- The private gitlink moves to the merged private PRs that release the batch application's gateway through the
  shared Worker release call and record the Durable Object namespace its query copy lives in, and that scope another
  private application's catalogue test to its own namespace rows (the recorded namespace made it fail).
- `tools/bazel/ci/private_diagnostics.py` lets the release step that fills the query copy through as
  `STEP,REPLICA,<outcome>`, so a failed fill shows in the public operation log.

## Merge order

After the private PR. The query entrypoint is already released (the application's release after the previous pin),
so the binding can deploy.

## Evidence

- `bazel test //personal-mcp:check`: 31 of 31 pass locally (graph and notes tool tests, runtime gates, tsc, lint).
  `.github/scripts` `test_personal_mcp_integration` and `test_wrangler_configs`: 54 pass; `drift_desired.py --check`
  is current. `test_private_diagnostics`: 12 pass.

## After release

- Personal MCP releases with the new binding; one `graph_resolve` call through the Personal Cloud connector answers
  with the copy's metadata (`replica`).
- The private application's next release goes through the shared Worker release call (`worker_release` steps), and
  the next reconcile finds no unregistered namespace.
