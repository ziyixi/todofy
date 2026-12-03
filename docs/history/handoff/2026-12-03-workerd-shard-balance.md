# Check the duration-balanced workerd shards

Branch: none
Status: merged
Archived: 2026-12-03

## Done

The workerd test shards are packed longest-first by recorded per-test duration from the committed
`tools/bazel/ci/test_durations.json` (130 public labels). `python3 tools/bazel/ci/metrics.py durations --output
tools/bazel/ci/test_durations.json` rebuilds it from recent main runs' public logs. An offline replay of the
2026-12-03 03:04 UTC main run moved the shard loads from 310/589/272 s to 406/380/384 s.

## Evidence

The first run that selected all three shards after the change (PR #230's branch run, 2026-12-03) took 157, 165 and
168 s for `Bazel (workerd-3)`, `(workerd-2)` and `(workerd-1)`, within 7% of each other. Refresh
`test_durations.json` with `metrics.py durations` when shard times drift apart or many workerd tests land.
