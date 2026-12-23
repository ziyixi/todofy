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
- KV store: a backup that was cut off and went on later no longer becomes the newest base when more was copied in between;
  a restore would have left those writes out.
- Jobs on the VPS: a run asked for by hand that waits in vain for another one stays owed, and the next look runs it.
- Personal MCP: a scheduled task whose time was changed keeps its owed run; taking over from another assistant also moves
  its stopped tasks and forgets old trials; a silent Watch no longer holds a Work tool.
- Piano: one kind of note the server has no room for no longer keeps the others, or a deletion, on the device; a score
  with too many pictures is refused before it is read.
- Newsletter: a refused tool call or a closed conversation of the model ends one direction of research, not the run. Its
  console opens the part with the model call a step names.
- Model Router: a write that was given up on at the end of a call counts its cost, to the safe side.
- Storage: the bound of the clean-up list follows the list of callers instead of a number of its own.
- Every app: maintenance mode means "down" in one place, the shared status.
- Exams: a refused question ends the exam, and what failed tries cost is counted.
- Watch: what the picker keeps, sends and says about a condition is what the owner set; lost block pictures, filtered
  changes and unsent tasks are named; a form's field called `id` no longer hides a block from the browser read.
- Tasks: a form, a row's editor or a goal keeps what was typed when a save is refused or its window closes; two devices'
  changes to one task are merged; lists read themselves again after a refused change; on a phone Plan and Focus stay as
  wide as the screen and their buttons can be reached. The same on the Mac where it has the screen.

## Remaining

- Home follows in the next pull request of the same branch. The Mac app still lacks the merge of two devices' changes and
  the guards for typed text and dates that the web page has now.
- Confirmed faults that nobody has begun are kept in one list outside the repository, named in the project's hand-over.

## Evidence

- The unit and workerd tests of every changed app, their linters and type checks, and the browser check of Money's page.
  The status program's test fails in 12 cases without the fix.

## After release

- Mail Hero: a `ListDeliveries` filter `waiting = true` is new; the page needs the Worker of the same release.
- The next release of a VPS service that cannot start should end after about five minutes, not forty.
- Watch: a watch keeps its stored outcome until its next check.
- Mac app: look once at a refused change on a scrolled Plan, Focus and Goals page.
