# One TypeScript base for the Workers

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- `tools/config/tsconfig.worker.json` holds the compiler flags that nine Workers repeated word for word (Home, Fleet,
  Links, Mailsort, Newsletter console, Recall, Storage, Tasks, Watch). Each of their `tsconfig.json` files now extends it
  and keeps only `include`/`exclude`.
- `tools/bazel/worker.bzl` gives the base to every action that reads a Worker's `tsconfig.json`: `:worker_config` (the
  type checks, the web-limits declarations, the runtime and smoke type checks) depends on `//tools/config:worker_tsconfig`;
  the lint and `application_sources` (the bundle, the runtime and smoke tests) get `//tools/config:worker_tsconfig_file`.
  Tasks' own root package does the same by hand; Home's and Fleet's web declarations extend `:worker_config`.
- The release archives of Links, Storage and Watch built before and after the change are byte for byte the same.

## Next

Carried by the next branch's own handoff:

- Web UIs' tsconfig bases (plain Vite: Links, Mailsort, Recall, Watch; React: Home, Fleet, Newsletter console), then the
  workspace packages, then eslint and vitest bases.

## Merge order and checks

- After the visibility ratchet PR. The nine Workers re-check and re-release with unchanged bundles.
