# Pin the private served prompts

Branch: claude/ops-pin-served-prompts
Status: in-progress
Updated: 2026-12-04

## Done

- The `private` gitlink moves from the revision #259 pinned to the head of private PR #160, which is private `main`
  with one change merged in: the private ops policy now compiles the three scheduled-task instructions (the ops round
  and the full and light briefs) into `OPS_POLICY` under `prompts`, and keeps the three fixed stubs the owner pastes
  once.
- Home has parsed and served `prompts` since #244 (released); the policy without `prompts` stays valid, so this pin
  only starts the serving.
- Nothing else changes in this tree.

## Remaining

1. Branch CI on this pull request: the selected private tests, the compiled policy checked with Home's parser and
   registry, the guarded-path check and `CI gate`.
2. Merge private #160 with a merge commit, re-pin that merge commit (same tree), archive this file, merge on the
   green SHA.

## Merge order

- This follows #259. The next private pin waits for this one.
- Its merge releases the private application and then redeploys Home with the new policy.
- It merges on a weekday, outside the early-morning collection runs and before Saturday's 01:00 PT update, while no
  collection job is running.

## Evidence

- Locally on the merged private head: `generate.py check` passes and the compiled policy is 50,366 bytes with the
  three `prompts` entries; the private ops tests passed before the private `main` merge, which touched no ops files.

## After release

- The `main` run: the private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is green.
- Home's `ops_overview` and `ops_brief` answers carry `instructions`; then the owner pastes the stubs
  (`handoff/ops-duet-stubs-paste.md`).
