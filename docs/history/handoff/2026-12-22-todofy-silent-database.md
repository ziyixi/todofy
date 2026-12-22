# Todofy goes on with the mail when its database does not answer

Branch: claude/project-thread-dhdwco
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The core waits 30 s for D1 (`limitedD1` in `packages/worker-kit/src/d1.ts`, taken over from Tasks, which uses it too).
  Before, one call without an answer held the core's only alarm, and every mail with it, until the platform ended it.
- What a write means that was given up on but stored is in `todofy/docs/gateway-contract.md` (section 4). Two rules are
  new: a mail delivered a second time starts the work too, and a silent database does not count toward the three crashes
  after which a mail is given up. The object keeps that mark in its own storage, not in D1.
- The test library has the fault `blackhole({ after: callReal() })`: the write is stored and its answer never comes.

## Evidence

- Seven new tests in `todofy/faults/service.fault.test.ts`: the write is stored unheard when a mail is kept, when its
  summary begins and when it is stored; the write arrives late; D1 is silent five times in a row; a read is silent; a
  report is stored unheard. Each ends with one summary, and the model is asked once where the write was stored.
- All seven failed on the old code. With the time limit alone four of them still failed, which is why the two rules exist.

## After release

- Todofy runs the merged commit or a newer one, new mail is summed up, and Home shows no failure for it.
