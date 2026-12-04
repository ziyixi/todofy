# Hand the private test shards positions in the private test list, not names

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- `tools/bazel/ci/private_target_index.py` (stdlib only, in `//tools/bazel/ci:check`). `encode` takes the private
  test list (`bazel query 'tests(@private//:check)' --output=label`, labels normalized as the private planner does,
  deduplicated) and the planner's selection, and writes `{"version":1,"universe_hmac":<hex>,"universe_count":<n>,
  "selected":[<positions in the planner's order>]}`. The key is the private checkout's tree id
  (`PRIVATE_TARGET_INDEX_KEY`): the list is ordered by each label's HMAC-SHA256 and its digest is an HMAC-SHA256,
  so the positions name no test without a private checkout. `decode` checks the digest and the document and writes
  the tests at the selected positions whose place p has p % n == i, the round robin the shards applied before
  (`awk 'NF && (c++)%n == i'` over the planner's list). Success prints nothing; a failure prints one fixed code
  (`PRIVATE_TARGET_INDEX_<CODE>`, status 1); a usage error exits 2.
- `.github/workflows/private-check.yml`, sharded mode only. A new plan step, `Index the selected private tests for the
  shards`, runs the planner's query with the planner's flags into a runner file and encodes; the plan job uploads only
  `private-target-index-<sha>`, kept 1 day. Each shard downloads it, and a new step, `Select this shard's private
  targets`, runs the same query and decodes into `private-shard-targets.txt`; the shard test step only lost its awk
  line. Both steps first read `git -C private rev-parse 'HEAD^{tree}'` (else `PRIVATE_TARGET_INDEX_KEY_FAILED`) and hand
  it only to the script's environment. Bazel's query output stays in runner files the step deletes and is printed only
  when the query fails (`PRIVATE_TARGET_QUERY_FAILED`); the query stops at the test steps' deadline (31 minutes after
  `Record the job start`), so the job's limit still never cuts off captured output. Single mode, the planner, the
  release and deploy jobs, permissions and the gate are unchanged.
- Docs: `docs/ci-cd.md` (Private checks) and `tools/bazel/ci/README.md`.
- Deploys nothing: no release facade depends on a changed file (see Evidence).

## Remaining

1. Push and get branch CI green (`CI gate`). Without a gitlink move, Private Bazel plans this branch in skip mode,
   so the new steps first run in the drill.
2. Drill on this branch (the lander makes both commits): one commit moves the `private` gitlink to the revision
   pinned by #224, so all three shards run; a later commit moves it back. In that run:
   - each shard prints the pre-change values for that revision: `PRIVATE_SHARD 0/3 targets=63 list_sha256=19d7d448444b`,
     `PRIVATE_SHARD 1/3 targets=63 list_sha256=28097bf660fd`, `PRIVATE_SHARD 2/3 targets=62 list_sha256=cb1d5b2a618b`,
     and its `PRIVATE_TEST_COUNTS targets=` equals that count;
   - every private plan and shard job passes and its log has 0 label lines
     (`grep -cE '@@?[^ /]*private//[A-Za-z0-9_]'` prints 0);
   - the run's artifacts (`gh api repos/ziyixi/todofy/actions/runs/<id>/artifacts`) list `private-target-index-<sha>`
     and no other private artifact.
3. Record the drill's results here, then archive this file in the last commit before merging.

## Merge order

After #236 (the private check's capture and deadline, which these steps reuse) and #237. Nothing else waits on it;
the private release retry pin uses the same branch name afterwards.

## Evidence

- Unit tests: `tools/bazel/ci/test_private_target_index.py` (synthetic labels only) checks encode then decode
  against real `awk 'NF && (c++)%n == i'` for 1, 2, 3, 7 and 12 shards over 2 and 7 selected tests, order
  preservation, canonical spellings, blank lines and repeats in the query output, unknown and duplicate targets, a
  different universe, the keyed order and digest (the whole list in name order gets other positions under each of two
  keys, and another key is a different universe), missing or malformed keys, 30 malformed documents, shard number
  checks before any file is read, empty selections and shards, and that no failure prints a label.
- Workflow tests (`.github/scripts/test_bazel_ci.py`): the stub Bazel answers `query 'tests(@private//:check)'` with
  synthetic labels in the `@@+local_repository+private//` spelling, reversed, after label-bearing WARNING lines. The
  real index and selection steps, on separate runners that share only the index, give shards 0 to 2 of 3 and shards 0,
  10, 11 and 13 of 14 byte-identical lists to the awk rule over an unsorted 11-test selection, print nothing and keep no
  query output; a failing query prints Bazel's output and `PRIVATE_TARGET_QUERY_FAILED`; a hanging one stops at the
  shortened deadline; a different shard query or private tree fails with `PRIVATE_TARGET_INDEX_UNIVERSE_MISMATCH`;
  without the tree id (stub Git) both steps fail with `PRIVATE_TARGET_INDEX_KEY_FAILED` alone before any Bazel command.
  The YAML test finds one upload (the index, `retention-days: 1`) and one download, and the key only in the script's
  environment. The existing shard tests now build their list through the real index and selection steps, and every
  existing assertion still holds, including the bound of deadline + 2 minutes within `timeout-minutes` - 2 (the steps it
  measures are unchanged).
- Bazel 9.3.1 (bats toolchain overridden with an empty stub, as the container cannot download it):
  `//tools/bazel/ci:check`, `//.github/scripts:audit_test`, `//.github/scripts:docs_test` and `//handoff:check_test`
  passed.
- Release impact: `attr(tags, 'release:', //...) intersect rdeps(//..., set(<changed files and rules>))` and the
  same with `recipe` are empty, and no public input of the private release depends on a changed file.

## After release

- The `main` run deploys nothing; Private Bazel plans in skip mode unless the gitlink moves.
- The next natural sharded run (a pin pull request whose diff selects more than 30 private tests) repeats the drill's
  checks: matching `PRIVATE_SHARD` and `PRIVATE_TEST_COUNTS` counts, 0 label lines, only the index as a private
  artifact.
- A shard re-run downloads the plan job's index: after a day, re-run all jobs of the run (the plan job uploads a new
  index), not only the failed shard.
- Rollback: revert the commits (weekday); nothing to undeploy.
