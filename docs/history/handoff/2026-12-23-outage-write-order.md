# Restore the simulated database on the next complete summary write

Branch: codex/outage-write-order
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Evidence and fix

The wake-up only schedules work. The test could restore D1 after rejecting a summary write but before the same attempt marked the message failed. A controlled restore on the fourteenth rejection reproduced failed_summary instead of complete.

Keep the injected outage through fourteen whole attempts, then restore all writes when the next summary write starts. Verify that exact attempt count in addition to the original one model call, one stored summary, one completion and zero crashes. The focused case passed four consecutive runs. All four uncached fault and handoff checks passed. Production retry behavior is unchanged.

## Merge order

Merge first and bring the fix into the affected host checks. Verify normal main checks after merging.
