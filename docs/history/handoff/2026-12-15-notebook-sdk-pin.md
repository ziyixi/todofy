# Private notebooks pin research SDK 2.11.0; release ancestry checks read compare status from page 2

Branch: claude/project-thread-ysef6h
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- Private gitlink: after the pandas 3 change ([archive](2026-12-15-pandas-three.md)), the private notebooks that
  install the locked environment ([archive](2026-12-15-notebook-environment.md)) pin research SDK 2.11.0 at that
  change's merge commit on main, so they run the SDK built for the locked pandas (private repository handoff).
- Private gitlink: the private release's ancestry checks read a GitHub compare answer's second page
  (`?per_page=1&page=2`). The first page also lists up to 300 changed files with patches; after a busy morning it
  passed the private request reader's 1 MB cap, so every private lane release failed with only the generic
  publication failure and could not record a newer receipt. The desired-state reader already reads page 2.
- The public lane scripts' ancestry checks (`private_source._contains`, `private_lane.on_main`,
  `private_revision._on_history`) read the same second page through `private_source.COMPARE_STATUS_PAGE`; their 4 MB
  reader would have failed the same way after a larger gap.
- The private release workflow now prints `PRIVATE_CAUSE=PRIVATE_RELEASE_FAILED` (the entry point's code for any
  failure without a reviewed code, as this one was) and `private_release_failed_bazel_query`; codes that name a
  private app or component still stay in the runner file.

## Evidence

- The private package's tests pass locally on this main; this PR's Private Bazel shards run them again.
- The release's receipt check, run locally against the live API with the failing inputs, failed on the truncated
  answer before the change and reads the last green release's receipt after it. The next private lane run after
  this merges is the live check.
- `test_private_source`, `test_private_lane`, `test_private_revision` and `test_private_catalog` require the second
  page (149 pass; 139 fail against the old calls); Ruff and the mypy ledger show no new findings.
- `test_private_release_workflow` exposes both new codes and still hides any other private code or extra text.
