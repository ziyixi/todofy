# The Newsletter console opens on charts of today's issue

Branch: claude/project-thread-vy3bo2
Status: merged
Archived: 2026-12-22

Part of the owner UI redesign approved on 2026-12-22. The console's first screen listed states and links; it now shows how
today's issue came about, in one screen at 1440×900.

## Done

- `newsletter.ui.v1` has `SummarizeRecentDays` (`GET /api/v1/runs:summarizeRecentDays`): the run of each of the
  overview's 14 days with its nodes, stories and funnel, and no story reasons. Newsletter answers it from the same
  snapshot rules as `GetOverview`; the Worker forwards it like every other read. A console released before its engine
  shows the newest issue and says the charts cannot be read, until the engine answers.
- First screen: facts, six steps, the newest issue, where the leads went, the run on a clock and the minutes of 14 days.
  A click opens one window (direction, node, day, reason for dropping, feeds, candidates, stories, review, delivery) at
  `#/?open=<kind>-<id>` ([README](../../../newsletter-console/README.md)).
- What waits for the owner is no longer listed here: it is in Tasks. The state of the service and its outside calls
  moved to the foot of 运行记录.
- Fixed on the way: a mapped step counted its running and waiting items as finished; one failed refresh replaced a page
  that was already read; the model calls of a running run were never read again.

## Order

The engine's image and the console ship from the same commit, in either order. A release of the engine can restart it
between two steps of a run, which then goes on, so the merge stays clear of the hours a day's issue is being written.
