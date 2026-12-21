# Vault fingerprints: the first check after release

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: vault, ci
Check: owner: run first vault fingerprint verification on owner machine

## Remaining

- After release: every app with a vaulted Worker secret or `do_state` credential (Model Router, Mailsort, Recall,
  Personal MCP, Mail Hero, Storage and Todofy; the website is exempt) reports `credentials` in its Ops status; Home shows `dashboard:vault_copy_unchecked` until the vault's copy (`VAULT_FINGERPRINTS`) is written, then
  each source's `vault_copy_stale` names what the vault still lacks.

Background: [the change](../../../docs/history/handoff/2026-12-10-vault-fingerprints.md) and
[Todofy's part](../../../docs/history/handoff/2026-12-10-vault-fingerprints-todofy.md).

## Disposition

The outstanding checks moved to `handoff/auth-security-live-checks.md`. Consolidation does not establish live acceptance.
