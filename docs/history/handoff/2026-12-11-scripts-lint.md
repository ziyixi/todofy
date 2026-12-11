# Deploy scripts and tools lint; no directory is left unlinted

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `scripts` preset (`tools/config/eslint.mjs`): `js.configs.recommended` + typescript-eslint's `strict` (no type
  information) + Node globals, for code outside every tsconfig.
- `scripts_lint()` (`tools/bazel/lint/defs.bzl`) lints a package's `.js/.cjs/.mjs/.ts/.mts` files, plain
  subdirectories included. 32 packages call it: every `<app>/deploy`, the apps' owner tools, `recall/shared`,
  `tasks/shared`, `contracts` (ops-v1) and each `tools/<name>` with scripts. The new-app template's `deploy` does too.
- Ten findings fixed, none frozen: deploy-vars tests build an environment without a key instead of `delete env[name]`;
  `worker-secrets.mjs` drops retired keys by filtering a copy; Model Router's restore tool reads an option without `!`.
- `lint_coverage_baseline.json` is empty: every TypeScript and JavaScript file in the public repository lints.

## Checks

- The 32 new lint tests and every touched deploy and tool package's tests (48) pass locally.
