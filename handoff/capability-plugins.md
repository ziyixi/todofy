# Login, health status, backup and reminders as parts an app includes

Branch: claude/project-thread-zsgia4
Status: in-progress
Updated: 2026-12-22

One pull request per step, one application at a time, behaviour unchanged and shown by tests. An application counts as
moved only when its old code is gone in the same pull request.

## Done

- Login, step 1: the component gallery, the Newsletter console and Fleet use the owner-app preset of
  `packages/edge-auth` (`createOwnerAppAuth`). `configured` moved into the preset; the three hand-written copies are
  deleted.

## Remaining

1. Login: Storage and Model Router, then Home. Mail Hero, Todofy and Personal MCP have different values on purpose
   (`packages/edge-auth/SPEC.md` §5.4) and stay.
2. Health status: one `opsEntrypoint(...)` in `packages/ops-kit`, first in applications that already use the package.
   The applications that do not yet use it change `pnpm-lock.yaml`.
3. Reminders into Tasks: Watch's outbox as a shared package, and the list of allowed sources in Tasks generated from the
   callers' `[[dependencies]]` instead of written by hand in code and in a D1 constraint.
4. The service framework's plugin interface (`tools/service-kit`, another branch) around the three.
5. Backup: only after the shared storage engine (another branch) merged and one existing backup was really restored with
   it. Old backup code goes after that restore, never before.

## Merge order

Nothing here waits for another branch, and nothing here touches `dashboard/`, `packages/ui-*`, `pnpm-lock.yaml`,
`packages/backup-kit`, `packages/backup-copy` or the submodule pointer.

## Evidence

- Old and new login decisions compared on 2,700 synthetic requests: three key-server states (answers, down,
  500), 9 settings, 20 header and cookie variants and 5 addresses. No different decision, and `configured` the same for
  all 9 settings. The only difference is the letter case and surrounding blanks of the owner's name under the local
  development bypass, which none of the three applications shows or stores.
- `//packages/edge-auth:check` and every test of the three Workers pass locally.

## After release

The three pages open for the owner, a request without a login is still refused, and Home shows the three applications
as before.
