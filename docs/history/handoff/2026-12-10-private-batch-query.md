# Pin a private batch application's read-only query interface

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- New contract `graph.query.v1` (`proto/graph/query/v1/graph_query_service.proto`): `GraphQueryService`, the
  read-only questions apps in this account may ask the private batch application's graph through a Workers service
  binding (no HTTP route): resolve a thing by a name or an identifier, find paths between two things, list a thing's
  links, and list the links that entered the graph in a time window. Every answer names the copy it was read from.
  Wire JSON like the other binding contracts: the TypeScript wire codec is generated (`//proto/graph/query/v1:ts`,
  registered in `gen_wire_ts.py`); api-linter exceptions sit in the file's header, each with its reason.
- The private gitlink moves to the private PR that keeps a copy of the application's queryable graph at its gateway
  (one SQLite-backed Durable Object, brought up to date by the application's jobs and checked weekly against their
  digest) and answers those calls from it.

## Remaining

- None in this PR: the private PR merged first and the gitlink names its merge commit.
- No consumer yet; the first one (a read-only tool of Personal MCP) is a later PR, after the gateway is released.

## Merge order

After the private PR.

## Evidence

- `bazel test //proto:check`: 50 of 50 pass locally (api lint, codecs, generation determinism). The private side's
  checks are listed in its PR; the full private suite runs here.

## After release

- `graph-release` in `private-ops.yml` ships the new gateway with its first Durable Object namespace, then runs the
  application's page job once, which fills the copy (step `replica`). The account inventory reports one unregistered
  namespace until the private side records its ID (a follow-up pin); no new secret, route or CronJob.
