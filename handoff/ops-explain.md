# Let fix runs explain items Home may not approve

Branch: claude/ops-explain-1797020118
Status: in progress
Updated: 2026-12-11

After the first fix runs, Duet's brief still listed every item waiting for the owner whose change Home may not approve
itself (a guarded path, an owner-only rule, attempts used up), most of them development side effects other threads
already handle.

## Done

- `ops_fix_list` also answers `explain` (`dashboard.ops.v1` `ExplainAssignment`, a list absent from an older Home):
  at most 8 items in `needs_owner` (never the self-test, an owner's question, a security item or a recovered one),
  each at most once a day, locked with an explanation lock (`approval` `explain` in `ops_fix_locks`, audit
  `explain_lock`) that takes none of the day's merges and only reports `explained`; the machine gains
  `needs_owner -fix_explained-> harmless` (`dashboard/worker/src/guardrails/gate.ts`, `items/machine.ts`).
- Tests: `test/guardrails.test.ts` (handout, once a day, merges, security, recovered, lock kinds, owner approval
  during the lock), `test/ops-agent.test.ts` (through the IDL), `items-machine`, runtime and PMCP fixtures.
- Docs: Home design §11, AGENTS (the fix runs' standing grant), the personal-cloud skill; PMCP tool description.
- Private: fix-run prompt v5 takes the `explain` list (private pull request, pinned here).

## Remaining

- Merge the private pull request, pin its merge commit, merge this one; the acceptance on live data stays in
  `handoff/ops-autofix-acceptance.md`.
