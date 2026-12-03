# Pin the private application's data-quality fixes, part 2

Branch: claude/project-thread-6dpc9w
Status: in-progress
Updated: 2026-12-03

## Done

- Pins the private submodule at the merge of the private application's data-quality fixes, part 2 (private #152):
  automatic retries and delayed rechecks for pipeline findings, resumed failed scheduled runs, a pre-cutoff fetch
  for a late reference file, and isolation (not blocking) of a single-security adjustment discrepancy that survives
  the rechecks. No quality rule, threshold or model change; acceptance never releases the gate.

## Remaining

1. `CI gate` green on this branch, then squash-merge.
2. The private deploy and the same-SHA `Personal cloud reconcile` pass on `main`.

## Evidence

The private collector suite (outside Bazel) gives the same environment-only failures as the private `main`; web
`tsc` and `vitest` pass; the proto descriptors without source info are unchanged. Details and the post-deploy checks
are in [private/HANDOFF.md](../private/HANDOFF.md).

## After release

The post-deploy checks run on the next daily quality reports and the next weekly cycle; they are recorded only in
[private/HANDOFF.md](../private/HANDOFF.md).
