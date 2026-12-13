# Run the browser checks on two runners

Branch: claude/project-thread-qq1qin
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Why

`Bazel (browser)` ran its 42 serial leaves (about 480 s of tests, two Tasks timer tests at 70 s each) on one runner
for 7 to 9 minutes and finished last in 11% of the branch runs of the week of 2026-12-07, with a median of 12.1 min
to `CI gate` in those runs.

## Done

- `plan.py` packs browser leaves over `browser-1` and `browser-2` the way it packs workerd shards; both share the
  `browser` cache family, so `run.py` still runs one leaf at a time per runner and CI prepares the browser environment
  for either shard (`matrix.cache == 'browser'`).
- `metrics.py durations` also reads browser logs (sharded, and the single group's older logs); the refreshed
  `test_durations.json` holds 42 browser leaves, which pack 242 s against 242 s.
- `tools/bazel/ci/README.md`, `docs/ci-cd.md` and `tools/bazel/browser/README.md` describe the shards.

## After release

- A branch run that selects the browser leaves shows `Bazel (browser-1)` and `Bazel (browser-2)` at roughly half the
  old group's time.
