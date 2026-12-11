# Shared packages lint, and no new directory may skip lint

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `package_lint(deps = [...])` (`tools/bazel/lint/defs.bzl`) lints a shared package with the root's ESLint: its `src`,
  `test` and root `*.ts`, with the type check's inputs, as part of the package's `:check`. Eleven packages call it:
  backup-copy, backup-kit, edge-auth, model-router-client, ops-kit, task-dates and worker-kit with `worker`;
  owner-client, ui-dom, ui-shell and ui-tokens with `web`.
- The packages' findings are fixed, not suppressed, except three commented exceptions: the `get<T>` shape of
  `ctx.storage.kv` in backup-copy (interface and test double) and ui-shell's own constant icon markup.
  edge-auth validates an `UncheckedPolicy` (every field `unknown`), so its fail-closed checks of app configuration
  stay visible to the type checker; `readToken` answers `{ token }` or `{ missing }`.
- Presets: a disable comment that suppresses nothing fails (`reportUnusedDisableDirectives`); `no-unused-vars` ignores
  rest siblings (a field destructured away); `worker` allows numbers in templates (still no objects, nullish, booleans).
- `.github/scripts/test_lint_coverage.py` + `lint_coverage_baseline.json`: TypeScript or JavaScript outside every
  `eslint.config.js` fails unless its directory is listed. 81 directories are listed today (planning-ui, Mail Hero,
  Todofy web, proto, deploy scripts and tools); the list only shrinks.

## Checks

- All 34 lint tests and the eleven packages' tests (55) pass locally; `//.github/scripts:audit_test` passes with the
  new test.
