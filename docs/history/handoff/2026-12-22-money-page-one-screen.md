# The money flow page on one screen

Branch: claude/project-thread-ig4n4z
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The page fits 1440 by 900: one line of facts, the flow at a fixed height, and the months, the comparison and the net
  worth as three small charts under it. It was 1,344 pixels high with two years of invented data.
- The panel of five steps became one sentence at the end of the facts; its window shows the steps.
- No empty boxes: a ledger that does not reach back a year is compared with the months before, one with nothing to
  compare shows where most of the money went, and without net worth its chart is left out. Names and monthly averages
  count only the months the ledger has.
- The flow names at most fourteen parts, five places and six accounts, so its last column stays readable.
- Windows show a chart first and at most eight single payments.
- `web/ui_check.json` holds two invented years, so the browser check draws the comparison too. It found that a step's
  spoken name did not contain what the step shows; both now say the same.

## Evidence

- `bazel test //money/web/...` passed; screenshots at 1440 and 390 with two years, with one month and with the check's
  data were looked at, and every window opened.

## Checks after the merge

- The live page after the first real hand-over: `handoff/money-ledger-checks.md`.
