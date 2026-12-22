# Costs of private model calls without known usage

Branch: claude/project-thread-p27af4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- A private Model Router call that ran out of time while its caller waited counted its reserved amount only in the
  isolate's memory, so the month's total fell again when the isolate ended. The amount is now in D1, marked as an
  estimate like the one of a call whose caller left ([the earlier record](2026-12-22-left-caller-costs.md)). The same
  goes for a call the provider answered without usage.
- Other failures of unknown usage, like an unavailable provider's, still count in memory only: they are mostly not
  charged, and recording them for the whole month could reach a caller's cap for nothing.
- The answer to the waiting caller is unchanged, and an estimate is never evidence that a per-call bound was broken.

## Evidence

- `runtime-left-calls.test.ts`: the two new tests failed on the old code. They also check that the amount counts once
  after the month is read from D1 again, and that an unavailable provider leaves no cost in D1.

## Checks after the merge

- Model Router's deployed version is the merged commit's or newer.
