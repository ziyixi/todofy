# GitHub secrets from 1Password: first runs

Branch: none
Status: merged
Archived: 2026-12-16
Area: ci, infra
Check: actions: secrets-sync.yml since=2026-12-15 branch=main event=schedule

The sync and rule SECRETS are on `main` ([archive](../docs/history/handoff/2026-12-15-github-secrets-sync.md)).
The one-time setup on the owner's machine ran on 2026-12-15 ([tools/github-secrets](../tools/github-secrets/README.md)):
the sync's GitHub token is stored, adopt copied every set secret into 1Password, the read-only service account
replaced the adopt one, and the check and sync runs on `main` that followed succeeded (the sync removed the two
`[retired]` names). Home watches the sync ([archive](../docs/history/handoff/2026-12-15-secrets-sync-watch.md)).

## Remaining

1. The next CI and deploy runs on `main` stay green with the synced copies.
2. After Home's next release: its digest holds no `actions_secrets_sync_failed` while the newest scheduled sync run
   succeeded.

## Done when

A scheduled Secrets sync run on `main` succeeds: every named secret has its item and nothing was changed on GitHub.

## Auto-archived

- 2026-12-16: probe satisfied (secrets-sync.yml succeeded on 2026-12-16 (1 run(s) >= 1)).
