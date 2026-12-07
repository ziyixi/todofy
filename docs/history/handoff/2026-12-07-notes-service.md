# Operations, gateway and off-site copies for a second private application

Branch: claude/project-thread-xh47t6
Status: merged
Archived: 2026-12-07

## Done

- `private-ops.yml` offers three more operations for the second private application in its own namespace:
  `notes-infra-plan`, `notes-infra-apply` (both print the reviewed plan line, like `infra-plan`/`infra-apply`) and
  `notes-release`.
- `private_diagnostics.py` accepts fixed `STEP,<NAME>,<OK|FAILED>` lines from a private operation's step events, so a
  failed private operation names the step that failed without printing private output.
- The `private` gitlink moves to the private commits that add the application, its gateway Worker, its off-site
  copies and monthly restore drill, and let `k3s-apply` create a namespace that its own manifests declare before the
  server-side diff of the objects inside it.

## Evidence

- Workflow and diagnostics tests cover the new choices, the plan line and every step code.
- The private unit tests run through the pinned source on this branch's CI gate. The application is outside the
  routine private release target, so a pin of it does not redeploy it.

## After release

- Dispatch `notes-infra-plan`, then `notes-infra-apply` with the plan line as `expect`, then `notes-release`.
- Later private steps of `notes-release` report `GATEWAY`, `GATEWAY_HEALTH`, `SNAPSHOT` and `DRILL` the same way.
