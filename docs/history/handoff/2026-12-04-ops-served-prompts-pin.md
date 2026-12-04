# Pin the private served prompts

Branch: claude/ops-pin-served-prompts
Status: merged
Archived: 2026-12-04

## Done

- The `private` gitlink moves from the revision #259 pinned to the merge commit of private PR #160 on private `main`.
  That change makes the private ops policy compile the three scheduled-task instructions (the ops round and the full
  and light briefs) into `OPS_POLICY` under `prompts`, and keeps the three fixed stubs the owner pastes once.
- Home has parsed and served `prompts` since #244 (released); a policy without `prompts` stays valid, so this pin
  only starts the serving.
- Nothing else changes in this tree.

## Merge order

- This follows #259. The next private pin waits for this one.
- Its merge releases the private application and then redeploys Home with the new policy.
- It merges on a weekday, outside the early-morning collection runs and before Saturday's 01:00 PT update; the
  private release admit defers a busy release on its own.

## Evidence

- Locally on the merged private head: `generate.py check` passes and the compiled policy is 50,366 bytes with the
  three `prompts` entries.
- Branch CI on the pre-merge pin of the same tree: the guarded public paths, the compiled policy checked with Home's
  parser and registry, and the six selected private tests passed; only the expected "pinned commit on private main"
  requirement failed before the private merge. The merge commit's tree equals that pin's.

## After release

- The `main` run: the private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is green.
- Home's `ops_overview` and `ops_brief` answers carry `instructions`; then the owner pastes the stubs
  (`handoff/ops-duet-stubs-paste.md`).
