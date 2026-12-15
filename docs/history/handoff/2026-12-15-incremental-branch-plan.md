# Incremental branch plans and the private root handoff rules

Branch: claude/project-thread-9jpxbr
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Why

The rule that a squash merge's tree equals a green branch run's tree (AGENTS, tree reuse) kept failing in practice:
`main` moves faster than a branch run (about 45 minutes), so a branch merged `main` in, ran every affected check
again and often found `main` moved once more. A merge queue is not available to a repository owned by a user
account, and batching or relaxing the rule would weaken what main's tree reuse proves. This branch keeps the rule
and makes catching up cheap instead.

## Done

- `releases.py baseline` outputs `verified_ancestor` on a branch push: the nearest of its first four first-parent
  ancestors not on `origin/main` whose tree has a green branch run with a push plan of that tree. One log line,
  `INCREMENTAL ancestor=<sha> run=<id>` or `INCREMENTAL none reason=<code>`; any lookup failure is a full plan.
- `plan.py --verified-ancestor <sha>` (branch push plans only, with `--base`) keeps only the leaves Target
  Determinator finds affected since both the base and that commit. Releases, recipes and `main_always` leaves keep
  the full selection, so main's `full` and `partial` reuse of the run read the same plan shape. A failed comparison
  logs `INCREMENTAL_FALLBACK` and keeps every affected leaf.
- ci.yml's plan step passes it for scope `none` without `--app` or a resumed release. Docs: docs/ci-cd.md
  (What runs), tools/bazel/ci/README.md.
- `tools/handoff/handoff_check.py`: `PRIVATE_ROOT_RULES_ENFORCED = True`, so the private submodule's root R1 (size)
  and R2 (static) are errors like the public root's. The private root passes with 0 findings on private main.

## Merge order

Merged together with the CI flake and slow test fixes (same branch, archived beside this file), so that branch's
own catch-up runs after merging `main` were the first incremental ones.

## After release

- A branch push after a green one logs `INCREMENTAL ancestor=` and its plan selector ends with "(incremental)";
  a push that only merged `main` selects only the leaves that merge touched.
