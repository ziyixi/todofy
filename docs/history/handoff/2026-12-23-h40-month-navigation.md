# Month links and browser navigation

Branch: codex/h40-month-navigation
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: money

## Done

- An explicit comparison stays with the selected months in the fragment. Existing month links keep the automatic comparison. Changing either selection replaces the entry.
- The shared dialog owns the single same-address Back step. Only aggregate kinds and an in-range net worth month can be restored from that history entry on Forward or reload. Named views stay in memory. No names, amounts or list positions enter the address or history.
- The shared packages and the Worker are unchanged.

## Evidence

- On the branch base, Back closed a named dialog at the same address. The month link lost the explicit comparison and Forward did not reopen savings. All three tests now pass.
- All 20 uncached Bazel targets passed, including 127 app web unit cases, the Worker and fault suites, the shared Back and overlay tests and CSS. The UI check opened the overview and a selected month at 1440 and 390 pixels using only the invented ledger.

## Merge order

- Independent. The shared dialog implementation is unchanged.

## After release

- On synthetic data, follow a link with a comparison, open a summary and check Back, Forward and reload in a browser. No live ledger was used.
