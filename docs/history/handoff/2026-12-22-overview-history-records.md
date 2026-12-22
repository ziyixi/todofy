# Daily history for the overview charts

Branch: claude/project-thread-5maa8v
Status: merged
Archived: 2026-12-22

The owner approved a redesign of the owner UIs on 2026-12-22 (Tasks is left out entirely): each app opens on one combined
chart, details open in a window with their own chart. Some of those charts need history nothing kept. This branch starts
keeping it; the pages that read it follow in their own pull requests.

## Done

- Home: `status_days` in HomeState, every entry's level at each half-hour tick and its daily counters' highest values,
  90 days (dashboard/docs/design.md §21).
- Fleet: `job_runs` in FleetState, one row per scheduled run the reports showed, 90 days (fleet/README.md).
- Storage: `namespace_days` in StorageState, every namespace's opening byte total of a UTC day, 365 days
  (storage/README.md).
- Home's and Storage's backup schema versions are 7 and 3; an older backup restores with the new table empty.

- Deploy state writes `history.json` on the `deploy-state` branch: the releases of the last 15 days by commit, with when
  the commit was merged and checked (tools/deploy-state/README.md). `history-seed.json` holds 2026-12-07 to 2026-12-22,
  read from GitHub's deployment records; delete it once the branch has its own file.

## Remaining

- No reader yet: the owner APIs for these tables come with the pages that draw them.

## Merge order

None.

## Evidence

The unit, runtime, lint and type checks of the three Workers pass locally under Bazel.

## After release

- Home's next backup lists `status_days` with one row; Storage's lists `namespace_days`.
- The `deploy-state` branch has a `history.json` after the next Deploy state run.
