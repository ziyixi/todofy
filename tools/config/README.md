# Shared tool configuration

One base configuration per tool, which the apps extend and add only their own parts to.

The rules these files carry are registered, with the checks that enforce them, in
[`tools/rules/rules.toml`](../rules/rules.toml).

- [`tsconfig.worker.json`](tsconfig.worker.json): the Workers' TypeScript flags. Each Worker whose flags are these
  (Home, Fleet, Links, Mailsort, Newsletter console, Recall, Storage, Tasks and Watch) has a `tsconfig.json` that
  extends it and lists only what it includes and excludes. Its runtime and smoke tests' `tsconfig.json` extend that one
  in turn. Bazel gives the base to everything that reads a Worker's `tsconfig.json`: `:worker_tsconfig` to the type
  checks (`ts_config` deps in `tools/bazel/worker.bzl`), `:worker_tsconfig_file` to the lint, the tests and the
  Worker's `application_sources`.
- [`tsconfig.web.json`](tsconfig.web.json): the web UIs' TypeScript flags (DOM, Vite and Vitest types). The plain Vite
  UIs of Links, Mailsort, Recall and Watch extend it.
- [`tsconfig.web-react.json`](tsconfig.web-react.json): those flags plus React's JSX and Testing Library's matchers.
  The React UIs of Home, Fleet and Newsletter console extend it. `tools/bazel/web.bzl` gives both bases to the type
  check (`:web_config`) and the lint; the bundle reads no tsconfig, so a change here leaves every web bundle the same.
- [`eslint.mjs`](eslint.mjs): the ESLint presets (`worker`, `web`, `scripts`). [`shared-promise.mjs`](shared-promise.mjs) is
  the repository's own rule in the `worker` preset, `house/no-shared-promise`: no module or factory variable keeps a
  promise that one request started for the requests after it.

Personal MCP and Model Router keep their own Worker flags; Tasks', Mail Hero's, Model Router's and Todofy's web UIs keep
their own web flags (they differ). Those packages still see the bases, because `worker_package` and `web_package` give
them to every package they build; nothing of them reaches a bundle that does not extend them.

A change to `tsconfig.worker.json` re-checks and re-releases every Worker that extends it. Moving the flags here left each Worker's release
archive byte for byte the same (esbuild follows `extends`).
