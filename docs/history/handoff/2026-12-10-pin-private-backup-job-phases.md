# Private backup jobs move several keys at a time and name a slow phase

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- The `private` gitlink moves to the private commit whose backup jobs upload, second-copy and download several keys
  at a time (objects before indexes before the manifest) and log each phase. It also carries the recovery vault tool,
  which now reads the private applications' held credentials from their platform declarations.
- A private release's snapshot step stopped at `job_no_reason` while the job was still copying a large backlog.
  `tools/bazel/ci/private_diagnostics.py` now allows `job_still_uploading`, `job_still_copying`,
  `job_still_downloading` and `job_still_running`, so a public run tells a slow job from a failed one.

## Evidence

- `test_private_diagnostics.py` covers two of the new steps; the private unit tests run through the pinned source on
  this branch's CI gate.
