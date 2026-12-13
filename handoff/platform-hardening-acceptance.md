# Accept the image pull, release base, Kubernetes API transport and host component changes

Branch: none
Status: follow-up
Updated: 2026-12-11
Area: platform, fleet, infra
Check: owner: verify image pull, Kubernetes API transport token, and Fleet host rules

## Done

Merged as `docs/history/handoff/2026-12-11-platform-hardening.md`. The Infra apply and the steps below are pending.

## Remaining

1. Infra apply on main: the plan creates the Kubernetes API transport's service token, policy and application
   (`k3s_api`), updates the runtime machine application (one destination fewer) and the platform tunnel
   configuration in place, and adds the sensitive output `k3s_api_bootstrap`. Nothing is replaced or destroyed. Until
   step 2 the private jobs keep reaching the API with the deployment token, which the new application still admits.
2. The owner's one-time setup of the transport token (private handoff). The next private release, `k3s-plan` and the
   Observer workload access job then reach the API with it.
3. After a private release has used the new token: detach the deployment policy from the `k3s_api` application in
   `infra/platform.tf` (and its test) in a small pull request, then apply it.
4. Done on 2026-12-11: the platform runs a release that carries `expected_source_sha`, and `.github/actions/deploy-vps`
   now passes `--expect-current` on every new release. Remaining: the next VPS release still settles. Later the field
   can become required.
5. Fleet's reports carry `host_components` with both rows `current`; Home shows no `host_component_outdated` and no
   `workload_image_pull_failed`.

## After release

Archive this file once items 1 to 5 are observed. If an item fails, fix it forward in a small pull request.
