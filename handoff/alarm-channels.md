# Keep each alarm on its own channel

Branch: codex/alarm-channels
Status: in-progress
Updated: 2026-12-23
Area: personal-mcp

## Done

Reviewed the schedule registry, alarm handout, trial and handover paths.

## Remaining

Reproduce channel mixing with synthetic tasks, scope scheduled and trial work to an explicit channel, preserve calls
without a channel and document the switch. Verify the app with uncached Bazel tests.

## Merge order

After the single memory change and before the assistant catalog update. No database or protocol migration.

## Evidence

Local checks pending.

## After release

Refresh the tool catalog. The owner can use the setup steps to replace global alarms with each channel's alarms and
check where messages land on a natural run. Never claim work from a conversation to verify the release.
