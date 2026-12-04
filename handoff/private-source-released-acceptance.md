# Accept Home's read of the newest released private source

Branch: none
Status: follow-up
Updated: 2026-12-04

## Done

Home's release and the resource reconciliation read their private inputs from the newest released private source
(`docs/history/handoff/2026-12-04-private-source-released.md`): the newest successful private release record on the
parent's history, not the gitlink. Home's receipt evidence carries `private_sha`; repairs reuse the recorded value.

## Remaining

1. On the landing `main` push: `Dashboard deploy` is green and the newest `dashboard` deployment record's evidence has
   `private_sha` equal to the private commit in the newest successful private release record at or before that push.
2. The same push releases Newsletter console as the recipe canary and runs the read-only `Recipe check (<app>)` legs
   for the other recipe users, all green, none reaching an upload or a `Release <app>` step. Note what this shows for
   item 1 of `handoff/recipe-canary-acceptance.md` (that item asks for a push that changes only the recipe).
3. The `Personal cloud reconcile` run after that push is green, with its inventory reading the released source.
4. On the next `main` push that moves the gitlink without a private release (`release=false`), Home keeps reading the
   previously released private commit, not the new pin.

## After release

Archive this file once items 1 to 4 are observed. Rollback: first complete any pending Home receipt through the
reconcile `record` operation, or confirm that the newest `dashboard` deployment record is a success; then revert the
squash commit, after which Home and reconcile read the gitlink again.
