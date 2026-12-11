# Old lint findings frozen per package; four more areas lint

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- Bulk suppressions: `run-eslint.mjs` passes `--pass-on-unpruned-suppressions`, and `eslint_test` adds the package's
  `eslint-suppressions.json` when it has one. A rule's count rising in a file fails; falling passes. Under
  `bazel run`, `ESLINT_SUPPRESSIONS=prune` lowers the counts in the source tree and `ESLINT_SUPPRESSIONS=all` freezes
  every current finding (for a newly turned-on rule or package).
- `eslint_test` defaults to the root's ESLint; `web_package` always lints (Mail Hero's and Todofy's UIs had none).
- Newly linted, findings frozen: Mail Hero's Worker (`worker` preset; 707 in src, mostly `any` from JSON and D1 rows
  and `!`), Mail Hero's UI (89), Todofy's UI (28), planning-ui (358, mostly async functions without `await`), proto's
  hand-written runtime, tests and ensure script (46).
- proto: `no-unnecessary-type-assertion` is off for `ts/wire-json.ts` only; on that file it does not finish (it
  re-derives protobuf-es's generic message types at each assertion; 4 GB heap, 15 min).
- Presets: every `*.mjs`/`*.cjs` is a Node script (untyped, `globals.node`); `globals` joins the root dev
  dependencies (already in the lock through the website).
- `lint_coverage_baseline.json`: 81 → 54 directories (deploy scripts, owner tools, `tools/*`, recall/tasks shared).

## Next

- Burn the frozen counts down app by app, pruning each file.
- Lint the remaining 54 directories (mostly `.mjs` deploy scripts).

## Checks

- All 39 lint tests pass locally; `prune` leaves an up-to-date file unchanged; a bad mode is refused.
