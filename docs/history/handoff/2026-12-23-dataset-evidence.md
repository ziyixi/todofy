# Research datasets SDK 2.11.2

Branch: codex/dataset-evidence
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Changes

Release research-datasets 2.11.2. Hash relative paths and bytes across nested modules, use that digest in both cache keys, and preserve the original builder contract and frozen golden. Evaluate exit dates per row across four known columns and the inactive-universe fallback. Keep gate_passed boolean and expose an unevaluable result for missing classes or values.

All three targeted tests failed before the fix. Changing the installed code previously reused 72 stale rows. The mixed-date fixture found two exits instead of five. The local SDK and handoff checks passed 9/9 without cached test results. Two synthetic cold builds matched byte for byte for history, last sessions and prospective data. Repeating the old release with different hash seeds exposed an unordered fixture. Sorting the synthetic sectors made its inputs reproducible.

## Verification

The short and long default fixtures had 68 and 172 rows. The additional panel had 2,808 historical rows and
36 prospective rows. With identical inputs the historical shards, prospective features, anchors, labels, missing
mask and macro row matched. The old and new releases used different process hash seeds for the final comparison.
The next client minimum (2.11.3, including its release candidate) is still rejected. No diagnostic output was retained.

## Merge order and follow-up

Use the regular public gate. Check the ordinary build and deployment receipts for consumers after merging.
