# Task completion history and bulk selection

Branch: codex/h40-task-history
Status: in-progress
Updated: 2026-12-23
Area: tasks

## Done

- Traced how web and Mac issue Undo, and how the Worker records occurrences for the history and GTD.

## Remaining

- Make an explicit Undo withdraw its own completion from counts and history while preserving a later ordinary reopen.
- Keep the remaining selection actionable on both clients when one task is gone or already complete.
- Check the shared contract, synthetic runtime and client cases.

## Merge order

- Independent of the editor and refresh work.

## Evidence

- Local checks pending.

## After release

- Check both client builds. Use synthetic tasks for all writes.
