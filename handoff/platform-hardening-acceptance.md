# Accept the image pull, Kubernetes API transport and host component changes

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: platform, fleet, infra
Check: owner: set up the Kubernetes API transport token, then look at Fleet's host row

## Done

Merged as `docs/history/handoff/2026-12-11-platform-hardening.md`. Its Infra apply ran on 2026-12-11 and made the
transport's service token, policy and application (`k3s_api`).

## Remaining

1. The owner's one-time setup of the transport token (private handoff). The next private release, `k3s-plan` and the
   Observer workload access job then reach the API with it.
2. After a private release has used the new token: detach the deployment policy from the `k3s_api` application in
   `infra/platform.tf` (and its test) in a small pull request, then apply it.
3. Fleet's reports carry `host_components` with the row `k3s` `current`; Home shows no `host_component_outdated` and no
   `workload_image_pull_failed`.

## After release

Archive this file once items 1 to 3 are observed. If an item fails, fix it forward in a small pull request.
