# The release step reads each service's own Flux file

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

The first release of the KV store after #1036 failed in Deploy before anything was published, and its running version
stayed. The step "Refuse to delete an object nothing marks for deletion" renders the service with
`flux build kustomization <service> --kustomization-file platform/flux/releases/releases.yaml`. #1036 had moved each
application's Kustomization from that file into `platform/flux/releases/<service>.yaml`, written from its `app.toml`, so
Flux answered `failed find kustomization with name 'kv-store'`. The Codex gateway and the Newsletter would have failed the
same way at their next release; the platform's own Kustomization is still in `releases.yaml`.

## Done

- `.github/actions/deploy-flux/action.yml` renders with the service's own file, and with `releases.yaml` for the
  platform.
- `.github/scripts/test_deploy_state_workflow.py` runs the step's choice for every service Flux releases and requires a
  Kustomization of that name in the file it picks. Without the fix it fails.

## Checked

With the Flux CLI version the step installs (2.10.2), the same command renders all four services: KV store 5 objects,
Codex gateway 3, Newsletter 5, platform 7, and `removals.py` accepts each.

## After the merge

The KV store's release runs again by itself, because Deploy retries what is behind. Look for `deploy (kv-store)` green and
for the new revision on the service's `/healthz`.
