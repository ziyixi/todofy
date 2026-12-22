# The format command leaves excluded files alone; Recall waits a bounded time for R2

Branch: claude/project-thread-zsgia4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `bazel run //:format` passes Ruff `--force-exclude`, as the check already did. Before, it rewrote the five feature group
  files of `packages/research-datasets`, whose exact source text keys stored features. Their bytes are unchanged.
- RecallState waits at most `BUCKET_WAIT_MS` (15 s) for each R2 call. Uploads and alarm passes run one at a time, so one
  write that never answered held every later upload and the archive's pass. Now that upload is answered 503 with
  Retry-After and the next ones go on. The limit covers the object's reads and deletes too: each already handled a failure.

## Checks

Both new tests fail without the change: the upload test hung until its own limit of 60 s, and the format test found the
excluded file rewritten. Recall's server, fault, type, lint and bundle tests pass.

After the release: Home shows Recall's status ok and uploads go on arriving.
