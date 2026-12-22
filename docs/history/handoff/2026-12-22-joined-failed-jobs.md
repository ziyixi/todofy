# An item set aside for one failed job opens again for another

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

One `workload_job_failed` item holds every failed job of an app. Since #1026 a job that joins opens a harmless or closed
item again. An item judged before that release stayed quiet: its evidence already named the new job when the rule came.

## Done

- **Home's inbox** (`dashboard/worker/src/items/project.ts`): the item's evidence keeps `joined`, the time a job last
  joined the failed ones. An item without it (judged before this release) opens once at the next check, if its job still
  fails.
- **A fix run's explanation** covers only the jobs its handout named (`reopenJoined`): when another job failed after the
  handout, the item opens again with the report, and the report is still recorded.
- **A shelved item** returns to `needs_owner` when another job fails, as it does when it turns critical.
- An item that opens again for another job loses its plan, which was about the first one.
- **The item's page** names the jobs that fail now in its title, and why each one ended with its exit code. Before, they
  stood under 原始计数 as raw keys.

No table, API or signal code changed.

## Checked

Unit tests of each case (`items-debounce.test.ts`, `items-machine.test.ts`, `guardrails-round-cases.ts`,
`ItemsView.test.tsx`), Home's runtime tests and `ui_check`.

## After the release

- Fleet's harmless `workload_job_failed` item opens again at the next check, or has recovered by then.
