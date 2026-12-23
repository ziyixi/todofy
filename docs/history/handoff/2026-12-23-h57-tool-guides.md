# Keep the skill short and serve detailed guides when asked

Branch: codex/h57-tool-guides
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

Keep existing names and checks. A read-only guide serves each topic, including cloud, memory and scheduled work.
The core fits in one page, keeps a version line and tells an alarm to repeat its original channel. Watch creation
carries number direction and landmark settings. Successful tool calls count only name, connection and UTC day.
Counters stay out of backups. Uncertain writes say so, search omits chart payloads, and the notes guide names
the readable notebooks. The run report limit and operations list were already current.

## Evidence

Before implementation, synthetic guide, Watch creation, write-failure, search and discovery checks failed.
The same workerd clients measured JSON.stringify of each tools/list result (UTF-8 bytes / characters, tool count).

| Connection | Before | After |
| --- | --- | --- |
| Main | 125606 / 125360, 84 | 88966 / 88876, 85 |
| Operations agent | 17085 / 17085, 10 | 13026 / 13026, 10 |
| Operations owner | 10096 / 10096, 6 | 6952 / 6952, 6 |
| Automation | 17486 / 17354, 13 | 10507 / 10443, 13 |

The saved skill went from 20,327 to 1,352 characters. These are not token estimates.
Of 81 fresh local Bazel results, 79 passed on the first run. Two Books backup cases failed near the daily
boundary and passed unchanged in a separate run. The separate fault test still needs a clock-boundary fix.
No live tool call was used.

## After release

Refresh discovery, save the versioned core once and verify the natural channel deliveries as recorded in
[the open check](../../../handoff/assistant-channel-checks.md).
