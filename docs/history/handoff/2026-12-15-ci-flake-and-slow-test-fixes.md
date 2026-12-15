# CI flake and slow test fixes from the weekly CI health suggestions

Branch: claude/project-thread-9jpxbr
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- Browser host preparation: on a GitHub-hosted runner, `//tools/bazel/browser:install_dependencies` and
  `:install_chromium_dependencies` (now a small Python wrapper around the locked Playwright CLI) remove the apt source
  files that name `packages.microsoft.com` before `playwright install-deps`. That host answered 403 on 2026-12-12 (a
  private plan job on `main`) and 12-14 (a `browser-1` shard), and the apt refresh exited 100. Elsewhere it changes
  no source. Covers every caller (CI, the private check, the website release, the account drill) without editing
  their workflows.
- Release read-back: `production.sh`, `worker_release.READ_BACK_WAITS` and `cloudflare.READBACK_WAITS` read again after
  5, 10, 15, 30 and 30 s (was 5, 10, 15). On 12-11 two Worker releases read the old and the new version in turn for
  the whole 30 s and failed although their deploy had succeeded. Image pushes already retry (#683).
- Mail Hero's Ops runtime test (8 workerd cases, 85 s locally, one after another) is three targets sharing
  `test/native-ops-runtime-harness.mjs`: the Ops calls (36 s), the shed guard (21 s) and the renewed shed guard
  (33 s); they ran side by side in 37 s locally.
- Private check: a test step that passes keeps the failed attempts' logs of a test that passed only on a retry, and
  the job seals and uploads them like a failure's (`::notice::PRIVATE_RETRIED_ATTEMPT_LOGS_KEPT`), so a private
  flake's first failure can be read.
- Bounds near their limit: the shared CPU meter's `assertBelow(name, value, bound)` records each measured number and
  its bound in the test's undeclared outputs before asserting; every app CPU test (Recall, Watch, Mailsort, Tasks,
  Storage, Links, Todofy gateway, Home x3, Newsletter console, Mail Hero x4) uses it. `run.py` reads the group's build
  events and prints `TEST_BOUND` / `TEST_BOUND_NEAR` (from 90%) for executed tests and `TEST_NEAR_TIMEOUT` for an
  attempt at 90% of its Bazel timeout; the weekly CI health runbook reads those lines. No bound changed.
- A newer branch push no longer waits behind its older run's gate: branch runs get a concurrency group per commit,
  and the new run's `Cancel superseded runs` job (actions: write only, no checkout) force-cancels the branch's older
  unfinished push runs, always() jobs included, best effort and needed by nothing. `CI gate` keeps `always()`, so a
  cancelled gate is never skipped (which branch protection would count as passing). On 12-15 an older run's gate
  waited 7 minutes for a runner while the next run stayed pending.
- Actions cache (owner saw "9 GB of 10 GB used"): from 12-07 to 12-15 `main` saved 382 entries; the repository entry
  (median 4.3 GB, 5.2 GB on 12-15) holds archives plus Bazel's extracted copies plus every older dependency version a
  prefix restore carried forward, so with the action caches one set filled the quota and the rarely used families lost
  their entries (12-13..15: browser restores missed 67% on branches, 80% on `main`; check 25-30%). The saving push now
  drops the extracted copies before planning and keeps only the archives planning read
  (`tools/bazel/ci/repository_cache.py`; a local whole-graph fetch read 2.2 GB of archives, and extracting them took
  60 s against 30 s from copies). Branches already only restored.
- Private action cache: every private restore missed (0 of 374 since 12-13) because it named another path, and an
  entry's version includes its path; it now restores under main's path and moves the outputs to the ephemeral dir.
- Branch runs' checks hold at most 5 runners (`max-parallel`). Between 12-13 and 12-15 the 20-job cap was full for 192
  minutes, nearly all branch jobs (6 to 9 branch runs at a time); `main` jobs waited a median 3 s but p90 174 s and up
  to 42 min. `main` already never cancels an in-progress run: its "cancelled" runs were the replaced pending one.
- Tasks reminder settings: two saves in flight together could put back each other's field (the owner API read the
  jobs object's settings, merged the masked fields and wrote the whole record), which failed the notifications
  browser test on a branch run (the summary time reverted after a reload). The jobs object now merges the masked
  fields itself with no await between read and write; `runtime_push-api_test` sends three at once and failed before.
- Private flakes: fixed in the private repository (details in its own handoff archive); this branch pins that commit,
  which also carries the private main's earlier unpinned commits.

## Evidence

- Local: the wrapper ran through `bazel run` in dry-run mode and, with `RUNNER_ENVIRONMENT=github-hosted`, removed a
  synthetic `microsoft-prod.list`; its unit test, the cloud-release tests, the release probe tests and the Bazel CI
  tests pass; the three Mail Hero targets and its lint pass. Bazel 9.3.3's build events list undeclared outputs one
  file at a time (`test.outputs/bounds.jsonl`) and mark a cached result `cachedLocally`; a throwaway workspace
  showed both, and `run.py` reads them (the zipped form too).

## After release

- Nothing to accept by hand: the weekly CI health run reads the next browser preparation and release read-back runs.
- The first `main` push that changes a lockfile logs `REPOSITORY_CACHE_PRUNE` in Changes; its saved size should be
  near 2.2 GB (the follow-up branch for incremental branch plans checks it while it is open). Compare later restores' hit rates (browser, check) and `main` jobs' queue wait (p90 174 s before) with
  the numbers above.
