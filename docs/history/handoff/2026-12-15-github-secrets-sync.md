# GitHub secrets from 1Password

Branch: claude/project-thread-7x7qei
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done on this branch

- `config/github-secrets.toml`: every Actions secret a workflow reads, with its scope; `[optional]` names that may stay
  unset; `[retired]` names the sync deletes.
- Live names compared with the file on 2026-12-15 (names and edit dates only): GitHub holds 36 (4 repository, 32
  production; no other environment and no Dependabot secret holds any). The 13 names the workflows read that GitHub
  does not hold are `[optional]`; the two GitHub holds that nothing reads are `[retired]`, so the first sync deletes
  them.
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

## Remaining

- [handoff/github-secrets-sync-acceptance.md](../../../handoff/github-secrets-sync-acceptance.md).
