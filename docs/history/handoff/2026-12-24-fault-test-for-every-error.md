# A fault test for every error

Branch: claude/project-thread-dgfg7t
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

Every error has a card ([signal cards](2026-12-24-signal-cards.md)), but for most of them nothing proved that the error
appears when its cause does. `tools/service-catalog/signal_baseline.json` lists those.

## Changes

- Home's own errors are proven by its production bundle beside synthetic neighbours: what it finds about any application
  and about its own work (`dashboard/faults/signals.fault.test.ts`), the workflows on main and the comparison with the
  account (`repository.fault.test.ts`), and what the account uses (`cloudflare.fault.test.ts`).
- Fleet's one table proves the errors of the VPS and of the services it answers for (`fleet/faults/signals.fault.test.ts`).
- The plugins' errors are proven once by the shared suites; `@ziyixi/service-test/status` also has the suites for an
  application that can do less (`guardFaults`) and for one whose operation pauses work (`pauseFaults`).
- Watch says why its broken watches fail: how many for each reason, never which ones. Its card says which reasons are ours
  to fix and which only the owner can settle.
- The status type `analytics` and its two errors are deleted: no entry used it, so they could not happen.

## Left open

- The applications still in the baseline; the file only shrinks.
