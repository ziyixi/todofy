# Second private application's backup jobs name themselves and report a failure code

Branch: claude/project-thread-xh47t6
Status: merged
Archived: 2026-12-08

## Done

- The `private` gitlink moves to the private commit whose backup jobs send a named User-Agent to their gateway. The
  first release's snapshot job sent Python's default User-Agent, which Cloudflare's browser check refuses with
  error 1010 before Access (as in `handoff-2026-11-01.md`), so the private operation stopped at `snapshot`.
- `tools/bazel/ci/private_diagnostics.py` allows `job_<code>` steps: a failed backup job's fixed code, or
  `no_reason`, so a public run names why the job failed while its log stays in the cluster.

## Evidence

- `test_private_diagnostics.py` covers two of the new steps and refuses an unknown `job_` name; the private unit tests
  run through the pinned source on this branch's CI gate.
