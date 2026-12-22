# Cover historical inputs and decision clocks in shard reuse

Branch: fix/training-reuse-v3-family-coverage
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Classify all registered data families for prefix reuse, cover terminal settlements and use the same visibility boundaries as the feature readers. Reject previous indexes and compare reuse against cold builds.

## Evidence

The index now accounts for all 36 families. Twenty-five contribute features and four contribute labels, with three shared and ten documented exclusions. Older indexes cold-build. The price stream retains sparse settlements, so the fingerprint never needs a second daily return scan in a normal build.

The old code reused a zero return after a settlement dropped from 100 to 60. The corrected incremental and cold outputs both return -40% and match on all 64 rows. A single historical days-to-cover correction from 1 to 40 invalidates all five affected feature cuts. Tests cover both sides of the inclusive next-session decision, observed availability, SEC timing, future-only intervals, byte equality, missingness and the actual count sent to the feature writer.

On the synthetic fixture with 65 instruments over 1,035 sessions, 11,840 of 13,696 rows were reused in each of the two outputs. Only 1,856 rows reached the feature writer. Five alternating runs with distinct cache directories had median times of 3.517 s with reuse and 4.021 s cold. In the 428-row control reuse cost 1.391 s versus 1.377 s cold. These are local fixture measurements. The final uncached Bazel run passed all selected tests, including the SDK suite, clock guard, type and documentation audits. Verify main checks and reconciliation after merge.
