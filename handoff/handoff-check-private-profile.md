# Let the private submodule reuse the handoff check

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- `tools/handoff/handoff_check.py` takes `--profile public|private` (default `public`). The private profile keeps the
  file-name, email and live run-link rules and drops the name-in-text, private-link, 32-hex and UUID rules, because
  the private submodule's own files are about the private application. Its root rules R1/R2 follow their own switch,
  `PRIVATE_ROOT_RULES_ENFORCED` (False), so flipping `ROOT_RULES_ENFORCED` later enforces only the public root.
- File mode (`--root-file`, `--handoff`, `--archive`) classifies and reports each path relative to the root file's
  directory, so Bazel's `../<repository>/` runfiles paths of an external repository classify like the main tree.
- Private Bazel's plan job runs `private/ci/handoff_privacy.py --public-root .` over the public handoff files on
  branch pushes only; a pinned private revision without that script is skipped with a fixed message.
- Tests: six new handoff check tests (the existing ones unchanged, their private-term assertions now use fixed
  messages) and a behavioural test of the new workflow step. `docs/ci-cd.md` describes both.

## Remaining

- Branch CI: Changes green (the merged-branch handoff step included), every `*_deploy` false, Private Bazel's plan log
  shows the skip message and `PRIVATE_PLAN_SUMMARY` with mode=skip and release=false, CI gate green. Expect about 139
  selected tests: any workflow change reaches them through the `//.github/workflows:files` glob filegroup; none is a
  release or a Worker recipe check.

## Merge order

Merge before the private per-branch handoff pin opens: its private check passes `--profile private`.

## After release

Main's CI gate and the same-SHA Personal cloud reconcile green with no deploy job; then archive this file.
