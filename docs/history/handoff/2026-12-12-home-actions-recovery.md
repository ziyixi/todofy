# Home sees a fixed GitHub Actions failure on the next tick

Branch: claude/project-thread-q287rt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Why

Home read one watched workflow per tick in turn (six workflows and a states listing), so a workflow was read again only
every three and a half hours. A main CI failure that the next push fixed within half an hour stayed an open
`actions_ci_failed` item for hours; an ops round escalated it to the owner and Duet reported it as waiting on the owner
while CI had long been green. The new-account drill's item behaved the same way.

## Done

- `dashboard/worker/src/github-actions.ts`: a tick still makes its one read in turn (the least recently read workflow,
  or the states listing every six hours), and then reads every other workflow whose kept run failed (`tickReads`,
  `failingWorkflows`). A failure that a later run fixed recovers on the next tick. A failed read ends the tick's reads,
  keeps what the earlier reads found and backs off as before.
- `ACTIONS_CALLS_PER_TICK` is 7 (the read in turn plus the six watched workflows at most), counted in
  `outboundPerTick()`; the registry test keeps the tick within `MAX_OUTBOUND_PER_TICK` with a full private catalog.
- Tests: unit tests for the re-read, its bound, the states listing beside it and a failed read in the middle of a tick;
  the workerd digest test shows a CI item resolving on the tick after the fixing run.
- `dashboard/docs/design.md` §4 and §4.1 and `dashboard/docs/limits.md` describe the new reads.

## Evidence

- Local: `vitest run` of the Home worker's unit suite (47 files) and the workerd `test/runtime/digest.test.ts`, `tsc`,
  ESLint and Prettier on the changed files.

## After release

- An `actions_*` item recovers within one tick (30 minutes) of the fixing run on main, instead of on its next turn.
