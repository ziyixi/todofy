# First fixes from the review of two days of merges

Branch: claude/project-thread-nu5spo
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Everything merged between 2026-12-21 22:00Z and 2026-12-22 22:00Z was read again as one whole. This is the first group
of fixes; each one has a test that failed before.

## Done

- Release status on the VPS: Kubernetes leaves out a count that is 0, so the status program answered "unknown" for a
  release that cannot start and the release waited its full time. It says "stopped" now, also when an image cannot be
  pulled or an init container keeps failing.
- CI: `main` no longer counts a merged pull request's private tests as run when that branch left `main` after the base;
  an unattended fix run's branch no longer takes the settings lane.
- Money's page: sums, refunds and the flow by account agree; a month without rows no longer empties the page; failed
  refreshes and imports are told; the chosen months stay in the address.
- Mail Hero's page: the overview's steps lead to the mail they count, a result is shown where the person looks, a held
  delivery says what holds it, links in a letter open in a new tab, a letter that was open for a moment counts as read.
- Model Router's page: Chinese words for refusals and failures, right counts for hours and batches, filters in the
  address, an hour of a private caller opens.
- Recall: a chart's bar opens the pages it counted, a refused addition keeps the chosen site list, the extension keeps its
  five minutes between uploads, and reading an object's bytes has the same time limit as asking for it.

## Remaining

- More groups (Watch, Tasks, the briefing console and others) follow in the next pull request of the same branch.
- Confirmed faults that nobody has begun are kept in one list outside the repository, named in the project's hand-over.

## Evidence

- The unit and workerd tests of every changed app, their linters and type checks, and the browser check of Money's page.
  The status program's test fails in 12 cases without the fix.

## After release

- Mail Hero: a `ListDeliveries` filter `waiting = true` is new; the page needs the Worker of the same release.
- The next release of a VPS service that cannot start should end after about five minutes, not forty.
