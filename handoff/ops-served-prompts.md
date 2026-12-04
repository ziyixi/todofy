# Home serves the scheduled runs' instructions

Branch: claude/ops-served-prompts
Status: in-progress
Updated: 2026-12-04

## Done

- `OPS_POLICY` may carry `prompts` (`ops_round`, `duet_full`, `duet_light`; plain text of at most `PROMPT_MAX` code
  points). Home parses it (`dashboard/worker/src/ops-policy.ts`) and serves the round's in ReadOverview and each read's
  in ReadBrief as `instructions` (`dashboard.ops.v1`, new optional fields and the wire format `Instructions`), beside
  the bounded brief. A policy without `prompts` serves none.
- Personal MCP's `ops_overview` and `ops_brief` descriptions name `instructions` as the owner's policy text for the
  scheduled run that reads it; every other text stays data.
- Why: the owner wants no more prompt pastes into Duet. The Duet tasks keep a short fixed prompt that reads
  `instructions` and follows only it; a new prompt then reaches the runs with a release.
- Tests: `//dashboard:check`, `//personal-mcp:check`, `//proto:check`.

## Remaining

- Merge before the private generator emits `prompts` (private branch `claude/ops-served-prompts`): a pinned policy
  with `prompts` is refused by a Home without this change.
- After both are live, the owner replaces the three Duet tasks with the stubs once (the last paste).

## Merge order

This first; then the private change, pinned with the next private pin.

## Evidence

Local checks above; the private branch's compiled policy (50,123 bytes, with prompts) passes this branch's
`ops-policy.mjs --check`.

## After release

ReadOverview and ReadBrief carry no `instructions` until a pin brings the private `prompts`.
