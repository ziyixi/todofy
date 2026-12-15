# Private merges: refuse until the pin PR is green

Branch: claude/project-thread-kf7cij
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `tools/bazel/ci/merge_ready.py --private-pr <n> --pin-pr <m>` (module `private_merge.py`) reads both PRs, the
  gitlink of the pin PR's head and that head's newest push run of `ci.yml`. It prints `PRIVATE_MERGE_READY` only when
  the pin PR pins the private PR's head and every latest job is green apart from the on-main pin job (and the jobs
  that only gather it); a red `Private order` job gives `PRIVATE_MERGE_REFUSED reason=PRIVATE_ORDER_FAILED`.
- AGENTS.md, `docs/ci-cd.md`, `tools/bazel/ci/README.md` and the rules-audit, doc-upkeep and dependency-upgrade
  runbooks make it the required step before merging any private PR. The private pin carries the same step in the
  private repository's own runbooks (tracked in its handoff).

## Remaining

- None on this branch: the private PR merged on `PRIVATE_MERGE_READY` and the gitlink moved to its merge commit;
  squash-merge once branch `CI gate` passes.

## Evidence

- Local: `test_private_merge` and `test_merge_ready` pass; ruff and mypy --strict are clean. Against live runs the
  judgement matched: runs whose only failure is the pin job read ready, a merged private PR reads
  `PRIVATE_PR_NOT_OPEN`.
- On this PR's own first run the command answered `PRIVATE_MERGE_WAIT reason=RUNNING` while jobs ran, then
  `PRIVATE_MERGE_READY … order=ran` once only the pin job (and the jobs gathering it) had failed and `Private order`
  was green; the private PR merged on that answer.
