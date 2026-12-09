# Daily mail report copies in the notes

Branch: claude/project-thread-1k97pm
Status: in-progress
Updated: 2026-12-09

## Done

- Todofy core: `runtime/notes_archive.py` (rules in `core/notes_archive.py`). The alarm loop, when no summary or
  op-run step ran, looks at most every 30 minutes at the newest stored summary and the default-size recommendation
  (two D1 reads) and sends the day's copy to the notes application's `ArchiveDocument` on the new `NOTES_ARCHIVE`
  binding (service `notes`, entrypoint `NotesApi`, source `todofy`, Todofy's own archive notebook): one document per
  UTC day (`daily-report:<day>`, folder `YYYY-MM`), the summary's categories as headings, the recommendation as a
  numbered list. Only an `ok` summary is kept; only a changed fingerprint is sent. Failures back off 1 minute doubling
  to 6 hours, `invalid_input` waits a day; every outcome sets the next time, so the alarm never spins. State is one
  JSON row in the object's SQLite (`notes_archive_state`). Without the binding nothing is read or sent.
- Wrangler (production and test config), the wrangler pin tests and drift-desired list the binding.
- Local checks: `tests/unit/test_notes_archive.py` 10 passed; the Todofy unit suite shows no new failures (the
  container's `test_pytest_setup.py` failures need xdist); config tests pass; drift check clean.

## To do

- Merge after green CI. The notes gateway's `ArchiveDocument` ships with the notes application's release operation;
  until then a copy fails and backs off.

## Post-release checks

- The day after release, Todofy's archive notebook holds that day's `邮件日报` document with its summary and
  recommendation; a later look sends nothing for the same day.
