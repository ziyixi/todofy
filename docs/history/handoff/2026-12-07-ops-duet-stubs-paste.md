# Duet tasks read their instructions from Home

Branch: none
Status: merged
Updated: 2026-12-07
Archived: 2026-12-07

## Done

- Home has parsed and could serve `prompts` from `OPS_POLICY` since #244. The private policy compiles the three Duet
  task instructions into it (private PR #160), and #261's release on 2026-12-04 started serving them as the
  `instructions` field of `ops_overview` and `ops_brief`
  (`docs/history/handoff/2026-12-04-ops-served-prompts-pin.md`).
- On 2026-12-04, after that release, the owner replaced the three Duet tasks' prompts once with the fixed stubs of the
  private `ops/prompts/stub-*.md`. Instruction changes are now private policy edits and a pin; the owner pastes
  nothing more.

## Evidence

- 2026-12-07, read from Home's owner API: the policy is active, the 10:34 PT round ended `ok`, the agent is not
  missing and no round is running. No `agent_missing` item has opened since 2026-12-04, so no round slot was missed
  after the paste.
- The round stub checks in only when `ops_overview` returns `instructions`, so a round that ends `ok` shows the round
  received and followed them. The brief tasks keep reading (last read 12:05 PT); their output stays in Duet, so this
  archive does not show whether they followed their instructions or fell back to their short notice.
