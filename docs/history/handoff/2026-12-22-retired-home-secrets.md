# Home's retired secrets leave the declarations

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The second half of two moves: the ops policy that Home now reads from its D1, and the fallback mail that ended on
2026-12-08. A deploy keeps the secrets it does not name, so a retired one goes in two steps: a release deletes it from the
Worker while it is still declared, then its declaration goes.

## Done

- `dashboard/app.toml` no longer names `OPS_POLICY_00` to `OPS_POLICY_23`, `ALERT_MAIL_API_KEY` and `ALERT_MAIL_FROM`; the
  secret manifests and `drift-desired.json` are generated again.
- The step that deleted them went with the `release-dashboard` action ([one Worker release](2026-12-22-one-worker-release.md)).
- `tools/cloud-config/worker-deploy.mjs` no longer has the all-or-none `group` of optional secrets, which only the mail used.

## Before the merge

- A release of Home from `deb64fc6` or later has run `Delete the retired secrets` without the warning
  `RETIRED_SECRETS_KEPT`. Without it the reconcile would report the leftover secrets as drift.

## After the merge

- The next reconcile reports no drift for Home.
