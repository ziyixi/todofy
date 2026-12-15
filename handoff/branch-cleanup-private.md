# Private repository branch cleanup

Branch: claude/project-thread-9zsch6
Status: in-progress
Updated: 2026-12-15

## Done

- The private repository gets its own weekly Branch cleanup workflow that runs `tools/branch-cleanup/cleanup.py`
  from this repository's `main` with its own token (private pull request, merged first).
- [Branch hygiene](../docs/branch-hygiene.md): the weekly run reads the private run's result instead of listing private
  branches for the owner; the cleanup README and the CI/CD table say the script serves both repositories.

## Remaining

- Merge the private pull request once this branch's Private Bazel checks of its pin pass, then put main's gitlink
  back (the private change is a workflow and documentation only) and archive this file.

## Merge order

Private pull request first, then this one.

## Evidence

- A list-only run of the script against the private repository from a cloud session kept every branch (open pull
  requests, unmerged work, `main`); actionlint and zizmor report nothing on the private workflow.

## After release

- The private workflow's first scheduled run (2026-12-21) succeeds; the weekly branch hygiene run reads it.
