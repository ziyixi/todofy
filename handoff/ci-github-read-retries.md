# CI retries of GitHub reads and downloads

Branch: none
Status: follow-up
Updated: 2026-12-03
Area: ci
Check: owner: verify retried GitHub read/download behavior on a natural transient failure

## Done

CI reliability from branch `claude/project-thread-gvj3gz`, landed on `main` as #226: the Target Determinator download
(public and private plan jobs) retries with `--retry-all-errors` and installs only after its checksum; release
selection retries GitHub reads and pages job listings at 50; `tools/bazel/ci/metrics.py` is a read-only operator
script for CI numbers (not run by Actions). Publishes nothing.

## Remaining

A Changes job that meets a GitHub 5xx should now retry instead of failing the gate. Confirm it on the next such
response in the Actions history, then archive this file.
