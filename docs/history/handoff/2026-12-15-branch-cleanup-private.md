# Private repository branch cleanup

Branch: claude/project-thread-9zsch6
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- The private repository has its own weekly Branch cleanup workflow that runs `tools/branch-cleanup/cleanup.py`
  from this repository's `main` with its own token (private pull request, merged first). Its Actions minutes fall
  inside the account's included minutes for private repositories (about five a month).
- `cleanup.py` also deletes a branch whose every commit a merged pull request of another branch took (current commit
  an ancestor of that pull request's head, merged a day ago): the pull request search names candidates by the commit
  and a comparison proves each. A first list-only run against the private repository found one such branch.
- `docs/branch-hygiene.md`: the weekly run reads the private run's result instead of listing private
  branches for the owner; the cleanup README and the CI/CD table say the script serves both repositories.

## Remaining

- None. The private pull request merged after this branch's Private Bazel checks of its pin passed; this branch then
  put main's gitlink back (the private change is a workflow and documentation only), so the next pin carries it.

## Merge order

Private pull request first, then this one.

## Evidence

- Private Bazel plan and all test shards passed on the pinned private commit.
- A list-only run of the script against the private repository from a cloud session kept every branch (open pull
  requests, unmerged work, `main`); actionlint and zizmor report nothing on the private workflow.

## After release

- The private workflow's first scheduled run (2026-12-21) succeeds; the weekly branch hygiene run reads it.
