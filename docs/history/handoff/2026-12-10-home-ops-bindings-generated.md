# Home's Ops bindings follow the app.toml files

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `catalog.py` generates Home's binding to every `ops_v1` entry (`dashboard/wrangler.toml`, region `ops-bindings`: the
  entry's own Worker's `Ops`, or Fleet's adapter for a VPS app) and Home's `OpsApp` type
  (`dashboard/worker/src/api-types.ts`, region `ops-apps`), both in entry order. A new app with an `ops_v1` status no
  longer edits Home's files; the catalog's check keeps both current. The order of Home's `[[services]]` changed to entry
  order; the set is the same.
- `dashboard/deploy/test/wrangler-config.test.mjs` checks the generated bindings' shape instead of a hand list.
- docs/service-catalog.md: the `ops_v1` row, the generated outputs and the regenerate diff list.
