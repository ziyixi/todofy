# Storage key gate, append keys, the Mail Hero copy drill and copy checks: live checks

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: storage, mail-hero
Check: owner: verify Storage key gate, append keys, and Mail Hero copy drill live

## Remaining

- After Storage's release: the post-deploy unknown-key probe still answers 401, and a key in force still reads and
  writes (any application's next backup or copy completes, and the VPS backup's and the code backup's next runs
  commit). Storage's Ops status shows `machine_refused_today` (0 or
  a small count) and no `machine_auth_refused`.
- An application moved to an append key (created in the Storage console with its pointer keys as update patterns)
  completes its next write cycle with no `WRITE_MODE_NOT_ALLOWED` in Storage's console; then its old read/write key
  is revoked there.
- The first drill of `mail-hero-copies` (due at the first drill Alarm after release): Storage's Ops status shows
  `drill_mail_hero_age_hours`, and neither `restore_drill_failed` nor `restore_drill_stale` names it (Mail Hero's
  own declaration stays pending: `handoff/mail-hero-copy-drill.md`). A failure's code is in Storage's
  `{"event":"restore_drill",…}` log line.
- After each TypeScript app's release (and Home's): its next copy job checks the last complete copy first; Home shows
  no `second_copy_missing`. One that appears names the app whose copy lacks files (`copy_missing`); its log line is
  `{"second_copy":{"missing":…}}`.

## Disposition

The outstanding checks moved to `handoff/storage-backup-live-checks.md`. Consolidation does not establish live acceptance.
