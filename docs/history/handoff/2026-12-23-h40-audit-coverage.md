# Audit the referenced packages

Branch: codex/h40-audit-coverage
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

Include checked Worker subpackages, plugins of the parent app used by a second Worker, and the Go jobs package.
Check package literals from BUILD files against the source tree that the repository audits actually see.

## Evidence

On the old graph the staged check missed Watch's page package, the KV Store jobs package and Todofy's programs.
The source and documentation input query gained their 25 tracked files, leaving seven platform test fixtures
and the private submodule outside those aggregates. The existing check targets were retained.
Fresh local Bazel results passed the repository audit (four shards), documentation, Watch page checks
and branch handoff.

## After merge

Check the affected tests on the branch and main. No change to application behavior is intended.
