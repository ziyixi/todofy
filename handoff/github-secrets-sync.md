# GitHub secrets from 1Password

Branch: claude/project-thread-7x7qei
Status: in-progress
Updated: 2026-12-15

## Done on this branch

- `config/github-secrets.toml`: every Actions secret a workflow reads, with its scope; `[retired]` names the sync deletes.
- `tools/github-secrets`: `sync.py` (the workflow's job: copies changed items, puts back hand edits and deletions,
  reports unmanaged secrets, deletes retired ones, keeps a ledger artifact), `put.py` (the owner's side: `set`,
  `token`, `root`, `status`, `sync`), `secrets_store.py` (manifest, `op` and `gh`; values only on stdin), tests with a
  fake `op` and `gh`.
- `.github/workflows/secrets-sync.yml`: hourly on `main`, on a dispatch (`sync`, `full`, `check`, `adopt`), and on a
  push to `main` that changes the file or the tool.
- Rule SECRETS (`.github/scripts/test_github_secrets.py`, `tools/rules/rules.toml`, AGENTS.md): the file equals the names
  the workflows read; a secret read by a job outside the production environment is a repository secret; only the sync
  workflow reads the 1Password token and its Adopt step reads each named secret once; no other code writes a GitHub
  secret (bootstrap and `infra_state.py values-json` now go through 1Password).
- `tools/cloud-bootstrap` stores a fresh account's secrets in 1Password and starts a sync (`store_production`), and
  creates the read-only service account when GitHub has none; REBUILD-PARITY counts that token as covered.
- Docs: `docs/ci-cd.md` (workflow row, "I want to" row, section "Secrets from 1Password"), `docs/rebuild.md`,
  `tools/cloud-bootstrap/README.md`, `dashboard/docs/setup.md`.

## Remaining (in order)

1. Merge after `CI gate`. The hourly sync then fails with `SECRETS_SYNC_MISSING_ITEM` until step 2: it changes nothing
   on GitHub while items are missing.
2. On the owner's machine: store the sync's GitHub token (`put.py token`), `put.py root --write`, `put.py sync --mode
   adopt`, then `put.py root` (read-only again), then `put.py sync --mode check` and `put.py sync`.
3. Compare the live secret names with the file: a name GitHub has and the file does not is reported as unmanaged; move
   names no workflow reads to `[retired]` once their values are known to live elsewhere.
4. Watch the next CI and deploy runs on `main` stay green with the synced copies.
5. Follow-up: Home watches `secrets-sync.yml` failures (ACTIONS_WORKFLOWS and its private ops policy rule).

## Checks after merge

- A Secrets sync run on `main` with `mode=check` lists no write and no failing finding.
- A later scheduled run reads only the token item (no secret changed) and succeeds.
