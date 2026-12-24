# Home wakes the repair run at once

Branch: claude/project-thread-dgfg7t
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

The second part of the alarm and repair design the owner approved on 2026-12-24. An approved repair waited for the
daily fix run, up to a day. Home now starts that scheduled task itself (`dashboard/worker/src/guardrails/wake.ts`,
`dashboard/docs/design.md` §14, Waking a fix run).

## Done

- `RepairWake`: due while `ops_fix_list` would hand something out, one POST from the Alarm, once more after 15 minutes
  without an answer, then two hours of rest, at most six a day; `ops_fix_list` answers a woken run outside the window.
- The optional secret `DASHBOARD_REPAIR_WAKE_TOKEN` through the usual path (1Password, Secrets sync, Home's release) and
  the optional policy field `fix_run.wake_task`. Without either nothing changes.
- Tests: `dashboard/worker/test/guardrails-wake.test.ts`, the workerd suite's `ops-agent.test.ts`, the deploy wrapper.

## After the merge

1. The private policy names the task, and its fix-run prompt says to ask for work again before it ends (a private
   change with a pin; Home's parser must be released first).
2. The scheduled task's own prompt skips the run record when it carries a `<routine-fire-payload>` block.
3. The new key is tried once by itself: Home's audit shows `wake` and, within minutes, `wake_answered`.
