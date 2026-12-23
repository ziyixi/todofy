# Keep each alarm on its own channel

Branch: codex/alarm-channels
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: personal-mcp

## Done

- `assistant_setup` lists each task's channel and gives each alarm its own prompt. Only tasks in the same channel
  and time zone can share an alarm within ten minutes of the first task.
- An explicit channel scopes due runs, owed runs and trials. The prompt and continuation keep the same arguments
  across connections. A global alarm can still take work in any channel.
- Moving a task with `schedule_set` preserves its owner, watch start, rule and runs. The old trials are cleared.
  The invitation to switch waits for all trials across channels. A channel with no enabled tasks stays silent.

## Merge order

After the single memory change and before the assistant catalog update. No database or protocol migration.

## Evidence

Before implementation, `bazel test --nocache_test_results --jobs=4 //personal-mcp/worker/test:unit_test` failed all
11 new cases, with 235 existing cases passing. At 07:30 and 08:01 the selector handed channel A's task to B. The
unscoped selector already reached both channels but the instructions left the next call's arguments implicit.

After implementation, `bazel test --nocache_test_results --jobs=4 --local_test_jobs=2 //personal-mcp:check` passed
all 16 targets locally, including 246 unit tests. All data was synthetic.

## After release

The owner check in `handoff/assistant-channel-checks.md` is pending. A deployment alone cannot verify
where the scheduler will send messages.
