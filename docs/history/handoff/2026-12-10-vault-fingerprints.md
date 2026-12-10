# Vault fingerprints: each app reports what it holds, Home compares with the vault

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- ops-v1 `OpsStatus.credentials` (field 14, at most 16): the name and fingerprint of each credential the app holds that
  its app.toml marks for the vault; never a value. `contracts/ops-v1/credential-fingerprints.json` holds synthetic
  cases for the fingerprint function, which `@ziyixi/ops-kit` (`src/credentials.ts`) and the private tool both check.
- `tools/service-catalog/catalog.py` region `vault-credentials`: each reporting app's `VAULT_CREDENTIALS`, generated
  from the vault checklist (its vaulted Worker secrets and `do_state` credentials); every public app with such
  credentials holds exactly one region, but those in `VAULT_REPORT_PENDING`. `vault_checklist` moved into catalog.py
  (completeness.py re-exports it) and leaves out a Worker's new `derived_secrets`.
- Reporting: Model Router, Mailsort, Recall, Personal MCP, Mail Hero (their `Ops` status, from the env) and Storage
  (its Durable Object, the Dropbox grant it holds).
- Home: its own three credentials, the optional Worker secret `VAULT_FINGERPRINTS` (owner-machine, derived: not in the
  vault itself), `worker/src/vault-copy.ts`, the digest's `vault_copy_stale` (per source) and `vault_copy_unchecked`
  (warnings), labels and guidance.

## Remaining

- Todofy and Website reporting, and the first check after release, moved to
  [the follow-up](../../../handoff/vault-fingerprints-followup.md).
- The private tool that writes `VAULT_FINGERPRINTS` merged in the private repository first (its own handoff).
- Home's bundle budget went from 285.0 to 295.0 KiB gzip (283.6 → 285.1 KiB measured).

## Merge order

- Independent of the private repository: Home reads unknown status fields leniently, and without `VAULT_FINGERPRINTS`
  it reports `vault_copy_unchecked` only.

## After release

- Home: the apps above report `credentials` (Home's `/api/v1` status reads show the field); `dashboard:vault_copy_unchecked`
  stays until `VAULT_FINGERPRINTS` is written, then each source's `vault_copy_stale` shows what the vault still lacks.
