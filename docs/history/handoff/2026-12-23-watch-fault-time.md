# Start the two Watch backup failures after the daily cutoff

Branch: codex/watch-fault-time
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

The synthetic job could cross its 11:23 UTC slot, start a third backup and delay the second Watch check. Set the existing virtual clock to noon before creating the Watch. Production schedules, the stalled bucket, the three attempts in each round, all advances within the rounds and both check assertions stay intact.

The old case failed at SERVICE_TEST_TIME=09:56. After the fix the fault suite passed at 09:56 and 11:22, and all 27 local Bazel targets passed with test-result caching disabled.

## Merge order

Merge before rechecking the watch navigation branch on main.

## After merge

Verify the normal main workflow. No schedule or service settings changed.
