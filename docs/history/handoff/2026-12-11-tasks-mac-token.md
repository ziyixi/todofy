# Tasks Mac app machine credential

Branch: claude/project-thread-pidcuk
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `infra/access.tf`: the Tasks Mac app's own Access service token (`tasks_mac`), a non-identity policy
  for it on the Tasks owner application only, and the sensitive `tasks_mac_bootstrap` output, exported encrypted like
  the other machine identities (`platform_export.py`, `infra_state.py`, `infra-apply.yml`). Guard, bootstrap and
  profile address lists and the expected object count include the two new resources.
- Tasks Worker: `authenticate` passes `serviceTokens: env.ACCESS_SERVICE_TOKENS` on the owner-app policy (edge-auth
  SPEC #38); unset admits no service token. Runtime test with synthetic tokens (`boundary.test.ts`).

## After merge

Merged as #500. The apply, the Worker var and the check on the Mac continue in `handoff/tasks-mac-followup.md`.
