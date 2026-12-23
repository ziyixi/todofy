# Leftovers of two finished migrations are gone

Branch: claude/project-thread-5y0r81
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Tasks' Todoist exporter, its import generator, their tests and their guide are deleted; the import ended in October.
  What the guide said about rows that still exist, saved filters and repeat rules is in
  [Tasks' backup guide](../../../tasks/docs/backup.md#one-time-todoist-import), its design and the
  [task-dates README](../../../packages/task-dates/README.md).
- The annual goals import wrote its SQL with a helper of the exporter. It now uses `privateText` of
  `tools/backup-restore`, with the same rules, and a test runs the tool from its input to its file.
- The named colours in `tasks/shared/colors.ts` lost the keys only the importer read. The Mac app's generated tokens are
  the same bytes.
- A website bootstrap no longer reads the release records of the site's former repository, and
  `WEBSITE_LEGACY_REPOSITORY` is gone from the workflows, the declared variables and the bootstrap tool. It was empty in
  production. A bootstrap always needs `WEBSITE_BOOTSTRAP_APPROVAL` now; every other gate is unchanged.

## Checks after the merge

- Deploy state's next record has no `WEBSITE_LEGACY_REPOSITORY` in `variables.json` and reports no drift.
- The website's release for this commit ends in success with its live verification passed, and the next daily content
  check finds nothing to do.
- Tasks releases once and opens as before. The Mac app is built once more without a change, because its workflow watches
  `tasks/shared/colors.ts`.
