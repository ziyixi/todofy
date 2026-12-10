# Pin a private Worker's release onto the shared Worker release call

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- Pins the private submodule: a private application's Worker now releases through
  `tools/cloud-release/worker_release.py` (archived in `2026-12-10-worker-release-module.md`): the hostname guard,
  the deploy, and the read-back that production serves one version at 100 % built from the private commit. Before,
  that release called Wrangler directly with neither check. Details are in the private handoff.

## Evidence

- The private release tests pass locally at the pinned commit (guard, deploy, status, version read in order; a build
  production does not serve stops the release). The pin PR's private Bazel run is the CI proof.

## Next

- That application's own release operation (dispatched, not part of the Private lane): its Worker release step passes
  with the new checks.
