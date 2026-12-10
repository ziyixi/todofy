# Mail Hero second copy

Branch: none
Status: follow-up
Updated: 2026-12-10

## Remaining

- Bind Mail Hero's second backup copy. The copy is implemented with `@ziyixi/backup-copy` but not bound in production:
  its Storage namespace would keep mail that Mail Hero's own retention deletes, so the binding waits for a rolling
  retention of the namespace ([second copies](../docs/backup-second-copies.md)).
- When it is bound, in the same PR: add the `BACKUP_COPIES` binding to `mail-hero/wrangler.toml`, the pair
  `"mail-hero": "mail-hero-copies"` to Storage's `BACKUP_OBJECT_CALLERS`, and replace the two `pending` opt-outs in
  `mail-hero/app.toml` (`[platform.second_copy]` with `namespace = "mail-hero-copies"`, `[platform.restore_drill]` with
  `by = "storage"`, which Storage's monthly drill then covers). Archive this file in that PR's last commit:
  `//tools/service-catalog:completeness_test` fails while a capability names an archived handoff as pending.

## Evidence

`python3 tools/service-catalog/completeness.py` lists every capability that is still pending and the handoff it names.
