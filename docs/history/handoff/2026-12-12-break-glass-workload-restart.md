# Restart a declared VPS workload from the administration workflow

Branch: claude/project-thread-p818xu
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Private administration gains `k3s-restart` and a `workload` choice (`newsletter`, `codex-gateway`), passed to the
  private entry point as `PRIVATE_K3S_WORKLOAD`; the private code restarts that Deployment as the administration
  user and waits for its new Pod.
- docs/ci-cd.md: the workflow row and a task row for a held release whose drain waits on Newsletter state.

## Remaining

None. The release daemon's own convergence (declared recovery instead of a hold) is separate work; this restart stays
the break-glass path for when the daemon itself is stuck.

## Evidence

`.github/scripts/test_private_release_workflow.py` (options, inputs, env, the step's output handling for
`k3s-restart`).
