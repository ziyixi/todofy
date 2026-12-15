# Home watches the secrets sync

Branch: claude/project-thread-7x7qei
Status: in-progress
Updated: 2026-12-15

## Done on this branch

- `dashboard/worker/src/github-actions.ts`: `secrets-sync.yml` joins the watched workflows (`actions_secrets_sync_failed`)
  and the ones that must stay enabled; `ACTIONS_CALLS_PER_TICK` 9 → 10 (one more than the watched workflows).
- Labels and guidance in the web app, `item-codes.json`, Home's design doc, tests (unit, runtime digest, the Python
  allowlist checks).
- The private ops policy rules the code as a security item for the owner; the private pin moves to the private `main`
  that holds it (the inventory check needs the rule).

## Remaining

1. Merge once the secrets sync runs green on `main` (handoff/github-secrets-sync-acceptance.md step 1), so Home does
   not report the sync's expected failures before its setup.
2. After Home's release: the digest has no `actions_secrets_sync_failed` while the newest scheduled run succeeded.
