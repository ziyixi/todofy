# Pin the private three-hour restore-check deadline

Branch: claude/project-thread-z7oria
Status: merged
Archived: 2026-12-09

## Why

- The private application's scratch restore check outgrew its one-hour Job deadline (run of 2026-12-09 14:20Z), and
  the reusable private release job allowed only 75 minutes for `restore-check`.

## Done

- Pins the private fix that sets a three-hour restore deadline and records a deadline as a timeout.
- `.github/workflows/private-release.yml`: `restore-check` job limit 200 minutes (other operations stay at 45);
  `.github/scripts/test_bazel_ci.py` follows.

## After release

- Dispatch one `restore-check` to replace the failed marker; the freshness probe turns green when it passes.
