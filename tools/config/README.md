# Shared tool configuration

One base configuration per tool, which the apps extend and add only their own parts to.

- [`tsconfig.worker.json`](tsconfig.worker.json): the Workers' TypeScript flags. Each Worker whose flags are these
  (Home, Fleet, Links, Mailsort, Newsletter console, Recall, Storage, Tasks and Watch) has a `tsconfig.json` that
  extends it and lists only what it includes and excludes. Its runtime and smoke tests' `tsconfig.json` extend that one
  in turn. Bazel gives the base to everything that reads a Worker's `tsconfig.json`: `:worker_tsconfig` to the type
  checks (`ts_config` deps in `tools/bazel/worker.bzl`), `:worker_tsconfig_file` to the lint, the tests and the
  Worker's `application_sources`.

Personal MCP and Model Router keep their own flags. Personal MCP's package still sees the base, because
`worker_package` gives it to every Worker it builds; it does not change that Worker's bundle.

A change here re-checks and re-releases every Worker that extends it. Moving the flags here left each Worker's release
archive byte for byte the same (esbuild follows `extends`).
