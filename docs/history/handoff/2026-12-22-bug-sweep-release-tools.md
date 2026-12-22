# Bug sweep: release and CI tools

Branch: claude/project-thread-4vltdq
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Second part of the read of both repositories (the first is
[backups, Home, Newsletter, Recall, website](2026-12-22-bug-sweep-backups-home.md)).

## Done

- **Worker releases**: a release that fails puts back what it changed and nothing else, also when a newer version went live
  meanwhile, and a repair no longer undoes a later release. The squash commit carries `Release-All: true`, because the
  canary does not run these paths.
- **Rebuild from zero**: a new environment can release Mailsort and keeps the release token it was given.
- **Deploy**: units that wait for a failed release stay held until its retry has run. Todofy's release probe asks again
  after a request that got no answer.
- **Private checks**: a failed plan's output goes into the sealed failure logs, as the other steps' does.
  `merge_ready.py --private-pr` refuses a merge when no private check passed in the pin's run, and the weekly audit
  reports one as `NO_CHECKS`.
- **Tasks Mac**: a change that follows a failed or cancelled run is built and published by the next one.

## After the merge

- Every Worker releases once and its read-back passes; `Personal cloud reconcile` is green for the same commit.
