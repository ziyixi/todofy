# ci test reachability

Branch: feat/ci-cover-all-non-manual-tests
Status: in-progress
Updated: 2026-12-21

## Done

Connect ordinary tests through their owning suites and expose the component site's check and release to the root. Check both invariants on the complete graph.

## Remaining

Check both graph differences and the CI gates.

## Merge order

Public coverage change before the companion pin.

## Evidence

Baseline queries found 62 non-manual tests outside CI and one invisible release.

## After release

Confirm browser shards and release selection on the push.
