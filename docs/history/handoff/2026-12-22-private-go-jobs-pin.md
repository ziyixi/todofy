# Move private jobs from Python to Go

Branch: claude/project-thread-vs9fxx
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `private/` points at the change that runs two private components' jobs as Go programs and deletes the Python they
  replace. Its record is in the private repository's own handoff files.
- `tools/bazel/ci/private_diagnostics.py` drops `kv_unconfigured`, which no private job reports any more, and knows
  three codes of a private job that until now only logged what went wrong.

## Remaining

- Nothing here; the live checks are the private repository's.

## Evidence

- `bazel test //tools/bazel/ci:private_diagnostics_test //tools/handoff:all` and the affected private packages' tests
  pass locally; the public half (`docs/history/handoff/2026-12-22-glibc-image-base.md`) merged first.

## After release

- The release run ends without `PRIVATE_DIAGNOSTIC=STEP,…,FAILED`.
