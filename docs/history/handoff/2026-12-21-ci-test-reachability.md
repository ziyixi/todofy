# ci test reachability

Branch: feat/ci-cover-all-non-manual-tests
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

Connect ordinary tests through their owning suites and expose the component site's check and release to the root. Check both invariants on the complete graph.

## Remaining

Check the final branch gate before merging.

## Merge order

Public coverage change before the companion pin.

## Evidence

Baseline queries found 62 non-manual tests outside CI and one invisible release.
Both differences are empty. All 62 recovered tests, the CI suite, the repository and documentation audits, and the handoff check passed locally without cached test results. The separate manual graph fixture needs Target Determinator, unavailable on this Mac.

## After release

Confirm browser shards and release selection on the push.
