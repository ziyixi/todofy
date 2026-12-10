# Mail Hero copy restore drill

Branch: none
Status: follow-up
Updated: 2026-12-10

## Remaining

- Storage's monthly restore drill reads the shared `backups/<job start>/` layout only, so it leaves Mail Hero's
  second copy out (`storage/worker/src/drill.ts` `DRILL_EXCLUDED`). Mail Hero's copy holds native snapshots
  (`snapshots-v2/<date>/<id>/` with the object files once under `objects/`).
- A drill of its own: restore the newest copied snapshot from `mail-hero-copies` into scratch resources (or check it
  against its manifest file by file) every month, with `restore_drill_failed` and `restore_drill_stale` on Mail Hero's
  entry; then replace the `pending` opt-out of `[platform.restore_drill]` in `mail-hero/app.toml` (`by = "self"`, or
  `by = "storage"` once Storage reads the layout and `DRILL_EXCLUDED` no longer names it) and archive this file in the
  same PR.

## Evidence

`python3 tools/service-catalog/completeness.py` lists every capability that is still pending and the handoff it names.
