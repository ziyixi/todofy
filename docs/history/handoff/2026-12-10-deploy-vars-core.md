# The last deploy-vars wrappers on the shared core

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- Home (`dashboard/deploy`), Mail Hero (`mail-hero/deploy`), Model Router (`model-router/tools`) and the website relay
  (`website/relay/deploy`) now declare their values on `tools/cloud-config/worker-deploy.mjs` like every other
  JavaScript wrapper; each keeps its path, its exported names, its `deploy-vars-inputs` lines and its commands, so the
  release actions, `drift_desired.py` and `ci_jobs.standard_action` read them as before.
- The core gained what those four needed, each covered by `tools/cloud-config/tests/worker-deploy.test.mjs`: an injected
  row that reads the deploy's time (`read(value, now)`, Home's passkey window), `owner: false` (the relay), optional
  secret rows and all-or-none groups (Home's GitHub token and fallback mail), `fits` (Home's per-secret bound), `notes`
  (Home's broad-token warning) and `secretsFile` (Mail Hero's checked --secrets-file). `owner` must now be declared.
- The relay's retired Notion inputs moved to `worker-secrets.mjs` `RETIRED`, beside the core's.
- One stricter rule for Mail Hero: like every other wrapper, an alias list with the same address twice is refused.

## Next

Carried by the next branch's own handoff:

- C7 (`proto/common/backup/v1`), last.

## Merge order and checks

- After the TypeScript base PR. Home, Mail Hero, Model Router and the website relay release with the new wrappers;
  the core change itself runs the recipe canary (Newsletter console) and every other Worker's check-only preflight.
- After release: each of the four deploys reports success (Home's Access probe, the others' production probe).
