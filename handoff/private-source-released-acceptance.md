# Accept Home's read of the newest released private source

Branch: none
Status: follow-up
Updated: 2026-12-04
Area: dashboard, private-lane
Check: owner: verify Home displays newest released private source revision

## Done

Home's release and the resource reconciliation read their private inputs from the newest released private source
(`docs/history/handoff/2026-12-04-private-source-released.md`): the newest successful private release record on the
parent's history, not the gitlink. Home's receipt evidence carries `private_sha`; repairs reuse the recorded value.

## Remaining

Items 1 to 3 were observed on the landing push `8092c7f9` (2026-12-04): `Dashboard deploy` green with `private_sha`
`3a020080` in the record, equal to the newest private release record (parent `f7f97344`); Newsletter console released
as the canary while the 12 `Recipe check (<app>)` legs only selected the source, read its tree and compared the
configuration (for `handoff/recipe-canary-acceptance.md` item 1: Home also released, for its own change); the
`Personal cloud reconcile` run after it was green. Two later pushes each released the private application and Home
recorded the newly released commit.

4. On the next `main` push that moves the gitlink without a private release (`release=false`), Home keeps reading the
   previously released private commit, not the new pin.

## After release

Archive this file once item 4 is observed. Rollback: first complete any pending Home receipt through the
reconcile `record` operation, or confirm that the newest `dashboard` deployment record is a success; then revert the
squash commit, after which Home and reconcile read the gitlink again.
