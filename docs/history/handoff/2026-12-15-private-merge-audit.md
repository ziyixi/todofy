# Weekly check of the week's private merges

Branch: claude/project-thread-kf7cij
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `tools/bazel/ci/private_merge_audit.py`: for each private PR merged in the window (default seven days, never before
  the merge rule reached main), it looks for a branch push run of `ci.yml` created before the merge that pinned the
  merged head and judges it as it stood at the merge time with the rule of `merge_ready.py --private-pr` (jobs that
  started before `CI gate`; the pin job and the jobs gathering it aside). Verdicts `OK`, `NO_PIN_RUN`, `UNFINISHED`,
  `ORDER_RED`, `CHECKS_RED`; exit 1 when any merge is flagged. Runs are read one day at a time (GitHub lists at most
  1,000 per filtered query) and gitlinks eight at a time.
- `docs/ci-health.md` step 2 runs it every week; flagged merges go to the run's out-of-scope suggestions.
  `docs/ci-cd.md` and `tools/bazel/ci/README.md` describe it.

## Remaining

- None on this branch: squash-merge once branch `CI gate` passes.

## Evidence

- `test_private_merge_audit` (synthetic GitHub answers) passes; ruff and mypy --strict are clean.
- A live run over one day's 38 private merges (before the floor existed) took 43 s. Spot checks matched the history:
  a merged head pushed after its pin, or 38 s before the merge, read `NO_PIN_RUN`; a merge while private test shards
  still ran read `UNFINISHED`; merges after green pin runs read `OK`.
