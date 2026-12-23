# Keep each alarm on its own channel

Branch: codex/alarm-channels
Status: in-progress
Updated: 2026-12-23
Area: personal-mcp

## Done

Reproduced channel mixing, idle-channel trial notices and missing continuation arguments with synthetic tasks.

## Remaining

Scope scheduled and trial work to an explicit channel, preserve calls without a channel and document the switch. Verify the app with uncached Bazel tests.

## Merge order

After the single memory change and before the assistant catalog update. No database or protocol migration.

## Evidence

Before the implementation, `bazel test --nocache_test_results --jobs=4 //personal-mcp/worker/test:unit_test` failed
all 11 new cases, with 235 existing cases passing. At 07:30 and 08:01 the selector handed channel A's task to B.
The unscoped selector already reached both channels but the instructions left the next call's arguments implicit.

## After release

Refresh the tool catalog. The owner can use the setup steps to replace global alarms with each channel's alarms and
check where messages land on a natural run. Never claim work from a conversation to verify the release.
