# Home: the ops policy has one way in

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Home reads the ops policy only from its D1, where the Settings workflow writes it when `main` moves the private pin. The
older way, 24 Worker secrets that every Home release wrote again, is gone.

## Done

- Home's reader lost the split, join, compress and expand code; the release and the private lane no longer compile the
  policy, and a policy change alone no longer redeploys Home.
- HomeState keeps the last text it accepted in its own storage, so a start while D1 cannot be read, or while the row is
  refused, keeps the policy in force. A backup leaves it out.
- The pull request gate still checks the pinned policy with Home's own parser before it can be merged.
- The Home release deletes the 24 secrets on the Worker, after the new version runs, in the step that
  deletes the retired mail's (`.github/actions/release-dashboard`).

## Still to do

The names stay declared in `dashboard/app.toml` until that release ran, since a release refuses a Worker with secrets
nobody declares. A small later change removes the names and the step.

## Check after the release

Home's log and inbox show no `ops_policy_invalid`, the Worker lists no `OPS_POLICY_` secret, and a new policy reaches Home
without a release.
