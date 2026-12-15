# Mail Hero and Storage take opsCall from ops-kit

Branch: claude/project-thread-cul0zg
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `mail-hero/cloudflare/src/native/ops-core.ts` and `storage/worker/src/ops.ts` drop their own copies of `opsCall`,
  the ops-v1 error-code list and `OP_CATALOG_ERROR_CODES`, and import them from `@ziyixi/ops-kit` (`src/wire.ts`), as
  the other seven Ops entrypoints already do. The copies were the same code with the same default list, so ops-kit
  needed no change: `getOpRun` still passes `OP_CATALOG_ERROR_CODES` to allow `not_found`.
- Mail Hero's `ops-core.ts` re-exports both names, so `ops.ts` and its tests keep their imports.
- Storage's `ops` target depends on `//packages/ops-kit:lib` instead of `//proto/ts:wire-json`.

## Remaining

- None; squash-merge once branch `CI gate` passes.

## Evidence

- `python3 .github/scripts/test_shared_code.py` passes with the same counts before and after (each copy was shorter
  than the check's stretch, so no baseline moves).
- Branch CI runs the Mail Hero and Storage unit, runtime, typecheck and lint targets.
