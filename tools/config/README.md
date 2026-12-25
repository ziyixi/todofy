# Shared tool configuration

One base configuration per tool, which the apps extend and add only their own parts to.

The rules these files carry are registered, with the checks that enforce them, in
[`tools/rules/rules.toml`](../rules/rules.toml).

- [`tsconfig.worker.json`](tsconfig.worker.json): the Workers' TypeScript flags. Every app's `worker/` has a
  `tsconfig.json` that extends it and lists only what it includes and excludes. Its runtime and smoke tests'
  `tsconfig.json` extend that one in turn. Bazel gives the base to everything that reads a Worker's `tsconfig.json`:
  `:worker_tsconfig` to the type checks (`ts_config` deps in `tools/bazel/worker.bzl`), `:worker_tsconfig_file` to the
  lint, the tests and the Worker's `application_sources`.
- [`tsconfig.web.json`](tsconfig.web.json): the web UIs' TypeScript flags (DOM, Vite and Vitest types), which the
  plain Vite UIs extend.
- [`tsconfig.web-react.json`](tsconfig.web-react.json): those flags plus React's JSX and Testing Library's matchers,
  for the React UIs and the shared React packages. `tools/bazel/web.bzl` gives both bases to the type check
  (`:web_config`), the lint and the bundle: Vite's transform reads a UI's `tsconfig.json` and the base it extends.
- [`eslint.mjs`](eslint.mjs): the ESLint presets (`worker`, `web`, `scripts`). [`shared-promise.mjs`](shared-promise.mjs) is
  the repository's own rule in the `worker` preset, `house/no-shared-promise`: no module or factory variable keeps a
  promise that one request started for the requests after it. [`mcp-version.mjs`](mcp-version.mjs) adds
  `house/no-hardcoded-mcp-version`: production `new McpServer(...)` calls must pass a dynamic build identifier (such as
  `BUILD_SHA`) instead of a static literal version.
- [`ruff.toml`](ruff.toml): the Python style every ruff configuration extends; Newsletter keeps its own, stricter one.
- [`mypy.ini`](mypy.ini): the Python type check of `.github/scripts/test_python_types.py`, for every tracked file outside
  Newsletter.

Tasks', Mail Hero's, Model Router's and Todofy's web UIs keep their own web flags (they differ). They still see the
bases, because `web_package` gives them to every package it builds; nothing of them reaches a bundle that does not extend
them.

A change to `tsconfig.worker.json` re-checks and re-releases every Worker that extends it (esbuild follows `extends`).
