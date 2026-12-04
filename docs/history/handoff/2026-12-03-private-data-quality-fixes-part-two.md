# Pin the private application's data-quality fixes, part 2

Branch: claude/project-thread-6dpc9w
Status: merged
Archived: 2026-12-03

## Done

- Pins the private submodule at the merge of the private application's data-quality fixes, part 2 (private #152, and
  #153 for the regression below): automatic retries and delayed rechecks for pipeline findings, resumed failed
  scheduled runs, a pre-cutoff fetch for a late reference file, and isolation (not blocking) of a single-security
  adjustment discrepancy that survives the rechecks. No quality rule, threshold or model change; acceptance never releases the gate.

## Remaining

None on this branch: it merges once `CI gate` is green. The private deploy and the same-SHA reconcile run on `main`.

## Evidence

The first CI run on this branch failed one private telemetry test: the plan tick loaded a slow module before its
cheap time-of-day gate, so a job in a fresh process spent about 0.7 s outside its timed phases. Private #153 checks
the gate first and adds a regression test; the pin moved to its merge.

The private collector suite (outside Bazel) gives the same environment-only failures as the private `main`; web
`tsc` and `vitest` pass; the proto descriptors without source info are unchanged. Details and the post-deploy checks
are in `private/HANDOFF.md`.

## After release

The post-deploy checks run on the next daily quality reports and the next weekly cycle; they are recorded only in
`private/HANDOFF.md`.
