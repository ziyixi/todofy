# Backup facts on demand

Branch: claude/backup-facts-1797948500
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `manualFacts` of `packages/backup-kit` reads whether the store is empty only when the caller asks for it. The read looks
  at the schema and a row of every table; Home did it at every alarm for two facts that need neither.
- Why now: Home's first tick in a new isolate read 24.58 and 24.73 reference ms on two CI runners, over its bound of
  24.00, and 20.5 to 22.1 on the others. A CPU profile of eleven first ticks gave this read 4 % of the tick. The bound
  stays as it is.
- `packages/backup-kit/test/write.test.ts` holds it: no table is read for the other three facts.

## Evidence

- Local: `//packages/backup-kit/...` and `//dashboard/worker/test/...` pass, the CPU test included. In the profile after
  the change the read is gone from the tick.

## After the release

Nothing to do. If the bound is reached again, the largest parts of a first tick are Home's digest (29 %) and the wire
check of the status answers (20 %).
