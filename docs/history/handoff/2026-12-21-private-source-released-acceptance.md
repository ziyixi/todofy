# Accept Home's read of the newest released private source

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: dashboard, private-lane
Check: owner: verify Home displays newest released private source revision

## Done

Home's release and the resource reconciliation read their private inputs from the newest released private source
(`docs/history/handoff/2026-12-04-private-source-released.md`): the newest successful private release record on the
parent's history, not the gitlink. Home's receipt evidence carries `private_sha`; repairs reuse the recorded value.

## Remaining

The initial release, canary checks and resource comparison passed.

4. On the next `main` push that moves the gitlink without a private release (`release=false`), Home keeps reading the
   previously released private commit, not the new pin.

## After release

Archive this file once item 4 is observed. Rollback: first complete any pending Home receipt through the
reconcile `record` operation, or confirm that the newest `dashboard` deployment record is a success; then revert the
squash commit, after which Home and reconcile read the gitlink again.

## Disposition

The outstanding checks moved to `handoff/ci-reconcile-live-checks.md`. Consolidation does not establish live acceptance.
