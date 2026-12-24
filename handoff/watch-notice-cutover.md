# Watch's notices move to 自动化

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: flows, watch, dashboard
Check: owner: none; an agent sets the cutover time once a real change has gone through a run of page_changed

The plan is [flows/docs/design.md](../flows/docs/design.md), section 8. `page_changed` and `page_broken` run on trial
(`trial: true`): they poll, judge and keep each run, and make no task. Watch's own notices make all of them.

## Remaining

1. See a real change go through a run, on the page of 自动化. A run of a watch that is not muted shows most: its last step
   holds the title and link a task would have had. A muted watch ends at 「这个网页设置为不提醒」. On 2026-12-24 the only live
   watch was muted and had no change yet, so no run existed.
2. One PR for both sides, released before the time T it names: `start.from: T` in place of `trial` in both flow files, and
   in Watch only events from before T: a change by `resolve_time`, a failure by `failure_start`. Two limits do no harm on
   trial and belong into that PR: a poll reads one page of `ListChanges`, the 50 newest changes not yet acknowledged; and
   a step without `at_most` gives up after 6 hours, where Watch's outbox keeps trying Tasks for 7 days.
3. After a real task from a flow, and once no failure from before T is open and Watch's last digest has left: delete
   Watch's path to Tasks (`watch/worker/src/tasks.ts`, that part of `notify.ts`, the binding, signals and documents) and
   its line in `dashboard/worker/src/registry-flows.ts`.
