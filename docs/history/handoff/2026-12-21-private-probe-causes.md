# Update the private component pin for clearer probe causes

Branch: claude/project-thread-yo782d
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Advance the private pointer: a private probe tells two causes apart and reports one more condition. Details are in the private handoff archive.

## Evidence

Local Bazel checks of the changed private targets passed. This branch's CI runs the selected private checks before the paired review merges. After the merge, the public health routes show the new build and read `ok`.
