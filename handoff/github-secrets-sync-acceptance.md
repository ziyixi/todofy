# GitHub secrets from 1Password: first runs

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: ci, infra
Check: actions: secrets-sync.yml since=2026-12-15 branch=main event=schedule

The sync and rule SECRETS are on `main` ([archive](../docs/history/handoff/2026-12-15-github-secrets-sync.md)).
Until the steps below run, every Secrets sync run fails before it reads anything (no 1Password token on GitHub) and
changes nothing.

## Remaining

1. On the owner's machine, from a checkout of `main` ([tools/github-secrets](../tools/github-secrets/README.md)): store
   the sync's GitHub token (`put.py token`), `put.py root --write`, `put.py sync --mode adopt` and read its run, then
   `put.py root` (read-only again), `put.py sync --mode check`, `put.py sync`.
2. The next CI and deploy runs on `main` stay green with the synced copies.
3. Follow-up: Home watches `secrets-sync.yml` failures (its Actions workflow list and the private ops policy rule).

## Done when

A scheduled Secrets sync run on `main` succeeds: every named secret has its item and nothing was changed on GitHub.
