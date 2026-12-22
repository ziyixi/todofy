# Flux on the VPS cluster

[Flux](https://fluxcd.io) (source-controller and kustomize-controller, nothing else) converges the cluster on what
Deploy published. Deploy pushes one service's Kustomize directory, its image digest filled in, as an OCI artifact in the
platform package and attests it ([flux-release](../../tools/flux-release/README.md)); Flux reads the artifact's tag every minute, takes only one that Deploy on `main`
attested, applies it and puts drift back every 10 minutes. It deletes an object only when the release that drops it
marks it for deletion ([flux-release](../../tools/flux-release/README.md), step 2), and removing a service's
`Kustomization` leaves the service running. Nothing outside calls into the cluster for a release. The Codex gateway and
the KV store are released this way; the release daemon still releases the Newsletter engine and the Platform runtime.

| Directory | Contents |
| --- | --- |
| [`controllers/`](controllers/kustomization.yaml) | The two controllers from `flux install --export` ([gotk-components.yaml](controllers/gotk-components.yaml), never edited by hand), the patches on it, and [access.yaml](controllers/access.yaml), every grant they hold |
| [`releases/`](releases/releases.yaml) | One `OCIRepository` (where a service's artifact is and who must have attested it) and one `Kustomization` (as whom and where it is applied) for each service Flux releases |

## Access

Upstream's install makes kustomize-controller a cluster administrator. Here neither controller holds a cluster-wide
grant: both watch `flux-system` alone, and kustomize-controller applies a release only as the ServiceAccount its
`Kustomization` names (`flux-impersonation`), which holds the few kinds its own namespace needs. Adding a service in
another namespace adds its ServiceAccount, Role and binding to `access.yaml`.

An artifact counts only with a Sigstore attestation of
`.github/workflows/deploy.yml` on `main`, the one `actions/attest-build-provenance` pushes beside it. Another
workflow's attestation, another branch's or none leaves the running release as it is.

## A failed release

Flux does not go back to an earlier release by itself: a Deployment that does not get ready keeps the
`Kustomization` not ready, Deploy's job for that service fails after its time and Home shows it. The next artifact
replaces a stuck one at once. To go back, revert the commit.

`kubectl -n flux-system get ocirepositories,kustomizations` says what Flux last took and applied. Fleet lists both
controllers under the platform (`flux-source`, `flux-kustomize`).

## Installing and changing it

Both directories are applied by [Private administration](../../.github/workflows/private-admin.yml), first
`controllers`, then `releases` (its kinds come with the controllers), each with `k3s-plan` before `k3s-apply`:

```sh
gh workflow run private-admin.yml --ref main -f operation=k3s-apply -f manifests=platform/flux/controllers
gh workflow run private-admin.yml --ref main -f operation=k3s-apply -f manifests=platform/flux/releases
```

To move to another Flux version, run that version's `flux install --export
--components=source-controller,kustomize-controller` over `gotk-components.yaml`, put the two images' digests in
`controllers/kustomization.yaml` and the CLI's version and checksum in
[`deploy-flux`](../../.github/actions/deploy-flux/action.yml), and apply `controllers` as above. `//platform/tests/flux` holds the rendered result to
what this page says.
