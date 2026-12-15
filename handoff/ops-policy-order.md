# Ops policy: Home changes before the private policy that needs them

Branch: claude/project-thread-aztj91
Status: in-progress
Updated: 2026-12-15

## Done

- The private check job's plan step "Check the compiled ops policy with the merge base's Home" (branch pushes only,
  right after the policy gate) runs the pinned private revision's own order check with the run's base and the
  repository cache; a revision without it is skipped. Workflow test in `.github/scripts/test_bazel_ci.py`;
  `docs/ci-cd.md` describes the order and the fixed codes.
- The private pin adds the check and its documentation (tracked in the private repository's handoff).

## Remaining

- Land after the gitlink queue ahead of it, moving the gitlink only forward: re-pin to the private merge commit,
  merge main, branch `CI gate` green, squash-merge.

## Evidence

- Local: the new workflow test and the policy gate's test pass; the private check's own tests pass, and a replay of
  the 2026-12-15 ordering break with the real Home parser fails with the expected fixed code.
