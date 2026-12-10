# Vault fingerprints: the last two apps, and the first check after release

Branch: none
Status: follow-up
Updated: 2026-12-10

## Remaining

- Todofy (gateway Worker) and Website (relay Worker) report their vaulted credentials too, then leave
  `VAULT_REPORT_PENDING` in `tools/service-catalog/catalog.py`: both need `@ziyixi/ops-kit` wired into their packages
  first (`withSecretFingerprints` on their Ops status, a generated `vault-credentials` region).
- After release: Model Router, Mailsort, Recall, Personal MCP, Mail Hero and Storage report `credentials` in their Ops
  status; Home shows `dashboard:vault_copy_unchecked` until the vault's copy (`VAULT_FINGERPRINTS`) is written, then
  each source's `vault_copy_stale` names what the vault still lacks.

Background: [the change](../docs/history/handoff/2026-12-10-vault-fingerprints.md).
