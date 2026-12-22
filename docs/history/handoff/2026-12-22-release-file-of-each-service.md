# Two services could not be released: the deletion check read them wrong

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problems

After #1036 the KV store and the platform failed in Deploy before anything was published, and their running versions
stayed. Both stopped at the step that refuses to delete an unmarked object.

**KV store.** The step "Refuse to delete an object nothing marks for deletion" renders the service with
`flux build kustomization <service> --kustomization-file platform/flux/releases/releases.yaml`. #1036 had moved each
application's Kustomization from that file into `platform/flux/releases/<service>.yaml`, written from its `app.toml`, so
Flux answered `failed find kustomization with name 'kv-store'`. The Codex gateway and the Newsletter would have failed the
same way at their next release; the platform's own Kustomization is still in `releases.yaml`.

**Platform.** Its settings are a ConfigMap that kustomize names after a hash of the content. #1036 changed the settings, so
the old name was gone from the next release and counted as a deletion nobody had marked
(`FLUX_REMOVAL_UNDECLARED ConfigMap/platform-runtime-config-…`). Every change of these settings would have stopped here.

## Done

- `.github/actions/deploy-flux/action.yml` renders with the service's own file, and with `releases.yaml` for the
  platform.
- `.github/scripts/test_flux_release_step.py` runs the step's choice for every service Flux releases and requires a
  Kustomization of that name in the file it picks. Without the fix it fails.
- `tools/flux-release/removals.py` takes a generated ConfigMap or Secret for replaced when the next release holds the same
  name with another hash. One that goes without a successor, or keeps its name without a hash, is still refused.

## Checked

With the Flux CLI version the step installs (2.10.2), each service's running release, pulled from the registry, and the
next one rendered from this commit went through `removals.py`: all four are accepted with 0 deletions.

## After the merge

Deploy retries what is behind, so both releases run again by themselves. Look for `kv-store deploy` and `platform deploy`
green and for the new revision on each service's `/healthz`.
