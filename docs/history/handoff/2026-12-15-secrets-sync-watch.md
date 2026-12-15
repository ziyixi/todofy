# Home watches the secrets sync

Branch: claude/project-thread-7x7qei
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done on this branch

- `dashboard/worker/src/github-actions.ts`: `secrets-sync.yml` joins the watched workflows (`actions_secrets_sync_failed`)
  and the ones that must stay enabled; `ACTIONS_CALLS_PER_TICK` 9 → 10 (one more than the watched workflows).
- Labels and guidance in the web app, `item-codes.json`, Home's design doc, tests (unit, runtime digest, the Python
  allowlist checks).
- The private ops policy rules the code as a security item for the owner; the private pin is `main`'s, which holds it
  (the inventory check needs the rule).
- Merged after the secrets sync's one-time setup: its adopt, check and sync runs on `main` succeeded.

## After merge

The check after Home's release is in the follow-up
[handoff/github-secrets-sync-acceptance.md](../../../handoff/github-secrets-sync-acceptance.md).
