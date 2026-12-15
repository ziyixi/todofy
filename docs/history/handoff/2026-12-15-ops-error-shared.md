# Mail Hero takes opsError from ops-kit

Branch: claude/project-thread-cul0zg
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `packages/ops-kit/src/wire.ts`: `opsError` takes any ops-v1 `ErrorCode` (it took only `invalid_input`, `busy` and
  `unavailable`), the type Mail Hero's own copy had.
- `mail-hero/cloudflare/src/native/ops-guard.ts` drops its copy; `ops-guard.ts`, `ops-core.ts` and `ops-catalog.ts`
  import `opsError` from `@ziyixi/ops-kit`, and `native_ops-guard` depends on `//packages/ops-kit:lib`.
- Follows the `opsCall` move (2026-12-15-ops-call-shared.md).

## Remaining

- None; squash-merge once branch `CI gate` passes.

## Evidence

- `python3 .github/scripts/test_shared_code.py` passes with unchanged counts.
- Branch CI runs ops-kit's and Mail Hero's unit, typecheck and lint targets and every other ops-kit user's.
