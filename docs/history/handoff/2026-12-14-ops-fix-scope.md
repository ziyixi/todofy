# Home tells the ops round which paths a code change may name; local backup-contract cases

Branch: claude/project-thread-y237pj
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- The ops round cannot read the repository, so its code-change plans named an app's top-level directory. Where that
  directory holds a guarded path of the private policy (some apps keep a guarded file beside the rest of their code),
  the scope touched it, Home's approval by the policy refused it, and the item waited for the owner even when the fix
  lay elsewhere; the fix runs could only explain such items. The guard itself is unchanged.
- Home (`dashboard/worker/src/repo-layout.ts`, design §4.3): a tick makes at most one more GitHub read
  (`LAYOUT_CALLS_PER_TICK`): `main`'s top-level tree, or the whole tree of one app directory that holds a guarded path,
  each every six hours (a directory again once the policy changed). It keeps only the directories' names and each such
  directory split around its guarded paths (at most 128 paths). The agent's `ops_item_get` carries `fix_scope` for the
  item's app (`AgentItemView.fix_scope`, `proto/dashboard/ops/v1/ops_agent.proto`): the directory whole, nothing when
  it is guarded whole, or the split, each path checked against the policy again. The private ops-round prompt
  (version 7) takes a code change's scope from it.
- `tools/backup-contract/cases.mts`: an app's own `tsc` (Workers types) refused `readFileSync(new URL(...))`; it now
  reads path strings. Outside Bazel it reads the built `bazel-bin/contracts/backup-retention-v1/cases.json` (refused
  when its statement is not today's `BackupRetention.lean`); the README says to build it first.

## After release

- Home's first ticks after its release read the layout (tick log `repo_layout`: `ok`); an `ops_item_get` of an item
  whose app holds a guarded file then carries `fix_scope` with its split.
- The next ops round that escalates such an item writes its scope from `fix_scope`, and Home approves it by the
  policy instead of leaving it to the owner.
