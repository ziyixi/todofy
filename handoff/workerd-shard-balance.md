# Check the duration-balanced workerd shards

Branch: none
Status: follow-up
Updated: 2026-12-03

## Done

The workerd test shards are packed longest-first by recorded per-test duration from the committed
`tools/bazel/ci/test_durations.json` (130 public labels). `python3 tools/bazel/ci/metrics.py durations --output
tools/bazel/ci/test_durations.json` rebuilds it from recent main runs' public logs. An offline replay of the
2026-12-03 03:04 UTC main run moved the shard loads from 310/589/272 s to 406/380/384 s.

## Remaining

On the next main run that selects all three `Bazel (workerd-N)` jobs, compare their durations; they should be within
about 15% of each other. Refresh the durations file when shard times drift apart or many new workerd tests land, then
archive this file.
