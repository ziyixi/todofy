# A second failed job opens the item again

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- One Home item holds every failed CronJob of an app (`workload_job_failed`), and its signature is only the severity. So
  a verdict on one job ("harmless until …") also hid another job that failed later: seen live on 2026-12-22.
- `dashboard/worker/src/items/project.ts` `jobJoined`: a job the item's evidence did not name counts as a change. A
  harmless or closed item opens again, an open one takes a new etag, so a verdict on the older evidence is refused.
- A job that recovers changes nothing, nor does a failure that only gives another reason (`job_<alias>_<reason>`).

## Left as it is

- A shelved item keeps the time the owner chose, and a reminder the owner dismissed on the strip stays dismissed.
- A fix run holds its item by a lock, not by the etag. A job that joins during that run is covered by what it reports.

## Evidence

- `//dashboard/worker/test:items-debounce_test`, `:items-store_test`, `:items-machine_test` and the handoff check.

## After release

- When a second job fails while Fleet's item is set aside, Home's 事项 shows the item as new with both jobs named.
