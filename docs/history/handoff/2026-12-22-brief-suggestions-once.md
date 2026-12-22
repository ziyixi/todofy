# Tell a suggestion once in the morning brief, and need no calendar

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `day_brief` counted every open suggestion of `agent_inbox` each morning, also those that main had carried out, because
  nothing ever closed them. It names a suggestion now on the first morning after it came. Rule proposals and owner
  actions stay in it until they are settled, as before; rule candidates are the weekly rules audit's and are not told.
- The weekly upkeep follows open suggestions up and marks the ones main has carried out `done`
  ([scheduled runs](../../scheduled-runs.md#state-and-suggestions)). The description of `inbox_resolve` allows that one
  case; every other decision still needs the owner's words.
- The brief's instructions no longer read or offer a calendar, and `assistant_setup` no longer names one. No task's text
  needs one, so a new assistant is set up without that login.

## Evidence

- `bazel test //personal-mcp:check` passes. `agent-inbox.test.ts` has the new case: told on the first morning, gone on
  the second, still open for the upkeep.

## After the merge

- Three of the six open suggestions were carried out by the change archived in
  [2026-12-22-weekly-ci-findings.md](2026-12-22-weekly-ci-findings.md): mark them `done` once the release is live.
