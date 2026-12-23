# Wait for expired bookshelf files before the rebuild snapshot

Branch: codex/rebuild-copy-window
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The old and new accounts must both have finished cleanup that was already due. Moving the synthetic clock
schedules each alarm, but the comparison could run before the bookshelf finished its two overdue steps.
Poll the existing test alarm within a bounded virtual interval and require exactly the four current files.
Keep the original row comparison and the reverse check on expected losses. No production code changes.

At 08:49 UTC, the original drill left two cleanup rows. The old copy had eight files. After two more alarm
steps, four current files remained. The unchanged comparisons and all five application checks then passed.
Fresh Bazel checks passed at 08:49 and 08:52 UTC and across midnight from 19:30. Local bundle resolution
used an explicit component extension on macOS. The separate filename fix owns that change.
Verify the main drill in Linux CI and recheck any branches previously blocked on this failure.
