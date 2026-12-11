# Tasks Mac app machine credential

Branch: claude/project-thread-pidcuk
Status: in-progress
Updated: 2026-12-11

## Done

- `infra/access.tf`: the Tasks Mac app's own Access service token (`tasks_mac`), a non-identity policy
  for it on the Tasks owner application only, and the sensitive `tasks_mac_bootstrap` output, exported encrypted like
  the other machine identities (`platform_export.py`, `infra_state.py`, `infra-apply.yml`). Guard, bootstrap and
  profile address lists and the expected object count include the two new resources.
- Tasks Worker: `authenticate` passes `serviceTokens: env.ACCESS_SERVICE_TOKENS` on the owner-app policy (edge-auth
  SPEC #38); unset admits no service token. Runtime test with synthetic tokens (`boundary.test.ts`).

## Remaining

1. Merge, then dispatch Infra apply with the reconcile's expect line (create 2, update 1: the Tasks application's
   policy list).
2. Commit the token's client ID as the Tasks Worker var `ACCESS_SERVICE_TOKENS` (an identifier; the client secret
   never enters the repository) and release Tasks.
3. The app on the owner's Mac signs in with the token and loads without a browser session.
