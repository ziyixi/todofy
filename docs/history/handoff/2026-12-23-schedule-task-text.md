# Read the current instructions when opening a scheduled task

Branch: codex/schedule-task-text
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The owner can read the latest saved instructions in a task detail. An authenticated, read-only request
looks up exactly one registered task. The service does not read the older versions, start a run or change
the schedule. The list and persisted page cache do not carry the body. Line breaks are preserved as text.
A failed read and a task without saved text have different messages.

Five new cases failed before implementation. All eight focused targets and then the combined 96 fresh
Proto, Home, assistant, documentation and handoff targets passed. Protocol compatibility passed against
the branch base. The checks used synthetic content only. Integrate the channel display before this change.
After release, verify both application revisions. No manual run or configuration change is needed.
