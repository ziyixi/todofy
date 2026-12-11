# Dead code sweep: unused exports, files and dependencies

Branch: claude/project-thread-6hrg77
Status: merged
Archived: 2026-12-11

## Done

- knip 6.55 over the TypeScript workspaces found 71 unused exports and 21 unused exported types with no importer
  anywhere (public, private or tests). Each one lost its `export`; the declarations nothing else in the file used were
  deleted, then whatever only they used (imports, helpers, a second knip round: `FINAL_STATES`, test `LABELS`,
  `CanaryDef`). TypeScript errors per package: 0 before and after (`tsc --noEmit` with `noUnusedLocals`).
- Larger pieces: Mailsort web's searchable label picker (the 其他… review UI is gone) and its CSS; Watch's
  `pendingCounts` (ops-v1 no longer reports it); Mail Hero's `reserveIngress`, `retentionCutoff`, `MoreLink`; Home's
  `allowancesFor`, `flowLine`, `formatClockSeconds`; the per-app JWKS/NBF constant aliases and `accessPolicy` in
  Links, Recall and Watch auth; backup/restore constant re-exports nobody imported.
- Unused files: `recall/extension/test/options-browser-runner.mjs` (recall/extension/bazel.bzl writes its own setup)
  and `tasks/web/test/bazel-vite.config.ts` (the `vite_bundle` macro generates its config); both were only globbed.
- Dependencies: `js-yaml` (proto devDependency and its catalog entry), `prettier` in tasks/worker (lint uses the
  root copy), runtime `d3-shape` in Mailsort web (d3-sankey brings its own). `@types/d3-shape` stays: the sankey
  types need it under Bazel.
- Python: Todofy core's `parse_retry_after` (a port of the retired Todoist client's header parser, test-only),
  `GEMINI_MODEL_TIMEOUT`, `todofy/tests/runtime/warm_up.py` (no target ran it), Newsletter's test helper
  `png_bytes`.

## Not removed, on purpose

- `mailsort/worker/src/dmarc.ts` (test-only; the D1 dmarc columns remain, so it may be a lost feature).
- Newsletter `NotionWorkspace.get_page`: tests use it to exercise read-error classification.
- Exports only tests use (about 100 backup/op-run constants re-exported for tests) and the package APIs whose index
  re-exports no one imports; knip's config treats package entries as public.
