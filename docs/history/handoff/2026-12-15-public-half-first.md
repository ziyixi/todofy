# The public half first: check a pin with the merge base's public files

Branch: claude/project-thread-kf7cij
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `tools/bazel/ci/private_order.py` (tests in `test_private_order.py`): `required` decides in CI's private
  preparation whether a branch push moves the gitlink and changes a public file outside the handoff files; `tree`
  commits the merge base's tree with the branch's gitlink and checks it out.
- `ci.yml`: job `Private order` (private-check.yml with `order: true`) when the preparation says so; `CI gate`
  requires it then. `private-check.yml`: input `order`; the tree step in the plan and shard jobs; the planner gets
  `--changed-from <branch commit>`; the fix-run gate, the on-main pin job and the rollback drill skip; artifact names
  carry `-order`. The ops-only step "Check the compiled ops policy with the merge base's Home" is gone: the order
  run's own policy gate checks the base's Home.
- `metrics.py` names the new jobs (category private-check). Docs: `docs/ci-cd.md` "Public half first",
  `AGENTS.md`, `tools/bazel/ci/README.md`.
- The pin carries the private planner's `--changed-from` and drops the private ops-only check (details in the private
  repository's handoff).

## Evidence

- Local: `test_bazel_ci`, `test_private_release_workflow` (one env-only failure, as on main), `test_private_order`,
  `test_metrics`, the private `test_plan`, docs checks and actionlint with ShellCheck on both workflows pass.
- This branch moves the pin and changes public files, so its own CI ran the order run on itself: the preparation
  logged `PRIVATE_ORDER required=true reason=required`, the tree step `PRIVATE_ORDER_TREE base=… head=…`, and the
  planner `PRIVATE_PLAN_SUMMARY mode=skip count=0` (the private change uses none of the branch's public files), green.
- The first branch run's ordinary private run failed one private test because the branch was behind main (main's
  newer pin and its public half were missing); merging main fixed it. The private PR merged after the next run was
  green apart from the pin job; the pin then moved to its merge commit.
