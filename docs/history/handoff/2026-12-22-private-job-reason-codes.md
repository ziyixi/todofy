# Name every reason a private release job can report

Branch: claude/project-thread-yn09sb
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `tools/bazel/ci/private_diagnostics.py` knows eight more codes a private application's jobs log when they fail. A release
  that ended on one of them showed `job_no_reason` or no step at all, so the cause had to be looked up elsewhere.

## Remaining

- Nothing.

## Evidence

- `python3 -m unittest tools.bazel.ci.test_private_diagnostics`: 13 passed.

## After release

- Nothing to check: the codes only show when a private job fails.
