# Workload image pulls, release base check, Kubernetes API transport identity and pinned host components

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- Observer and Fleet: a labelled workload row carries `image_pull_failed` while a current Pod waits on its image
  (`ErrImagePull`, `ImagePullBackOff`); Fleet warns `workload_image_pull_failed` on the owning app's status after the
  same ten minutes as `workload_unready`, with Home's label and guidance.
- Deployment daemon: `CreateRelease` takes an optional `expected_source_sha`; under the controller's step lock a
  creation whose selected workloads deploy another source (or none yet) is refused with `RELEASE_BASE_CHANGED`
  (ABORTED). A request without the field is not compared. `tools/vps-release/deploy.py --expect-current` reads the
  node status and sends it; CI does not pass the flag yet.
- `infra/platform.tf`: the k3s API hostname has its own machine Access application with its own service token's
  policy first and the deployment policy after it; the runtime application lists only the runtime host, and the
  tunnel's TCP rule requires the new application's audience. Sensitive output `k3s_api_bootstrap` (encrypted one-time
  handoff, `k3s-api-bootstrap.cms`), cloud bootstrap capture, reconcile pin and hostname check follow it. The private
  release callers and Private administration pass the optional `K3S_ACCESS_CLIENT_ID`/`_SECRET`; the private transport
  presents them when set and the deployment token otherwise. The Tasks Mac handoff upload waits for the export input.
- Observer and Fleet: the platform image carries `platform/versions.json`; the observer reports `host_components`
  (k3s from the kubelet version, the platform connector's binary hashed against the pinned build, mounted read-only),
  and Fleet warns `host_component_outdated` while one is older than the pin. Nothing upgrades the host automatically.

## Next

- `handoff/platform-hardening-acceptance.md`: the Infra apply, the one-time transport token setup, switching the
  release base check on in CI, detaching the deployment policy from the Kubernetes API application, and live checks.
