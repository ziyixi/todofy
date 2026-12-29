# Flux on the VPS cluster

[Flux](https://fluxcd.io) (source-controller and kustomize-controller, nothing else) converges the cluster on what
Deploy published. Deploy pushes one service's Kustomize directory, its image digest filled in, as an OCI artifact in the
platform package and attests it ([flux-release](../../tools/flux-release/README.md)). Flux reads the artifact's tag
every minute, takes only one that Deploy on `main` attested, applies it and puts drift back every 10 minutes. It deletes
an object only when the release that drops it marks it for deletion
([flux-release](../../tools/flux-release/README.md), step 2), and removing a service's `Kustomization` leaves the
service running. Nothing outside calls into the cluster for a release. Each service has its own `Kustomization`, so one
that is suspended or stuck holds no other.

| Directory | Contents |
| --- | --- |
| [`controllers/`](controllers/kustomization.yaml) | The two controllers from `flux install --export` ([gotk-components.yaml](controllers/gotk-components.yaml), never edited by hand), the patches on it, [access.yaml](controllers/access.yaml), every grant they hold, and [observer.yaml](controllers/observer.yaml), what Fleet's observer may list outside its own namespace |
| [`releases/`](releases/kustomization.yaml) | One `OCIRepository` (where a service's artifact is and who must have attested it) and one `Kustomization` (as whom and where it is applied) for each service, and the [K3s upgrade](#k3s) |

## Private applications

The private application's cluster part is released the same way. The [Private lane](../../docs/ci-cd.md#private-lane)
pushes its images and its manifests as signed OCI artifacts into one private package, Flux takes only what the private
release on `main` signed, and a restricted ServiceAccount applies it. A release opens no session to the cluster: its job
waits for the receipt that the [status API](../go/status/README.md) reads from Flux. Settings that a private application
reads at run time come from the private repository's `main` instead of an artifact.

The objects and the grants are in that repository (`private/k3s/flux`). Only Private administration applies them, and
that apply also installs the read-only pull credential. What is not a release stays with
[Private operations](../../docs/ci-cd.md#private-checks): an application's own Secrets, checks and drills, under a right
that is bound namespace by namespace and never cluster-wide.

## Newsletter settings artifact

[`settings-newsletter/`](settings-newsletter/kustomization.yaml) is a staging template. The
[settings workflow](../../.github/workflows/settings.yml) copies it and the exact `bundle.json` bytes the engine checked
into a clean artifact directory, signs the artifact and tags it `settings-newsletter`. The validation receipt and
source files stay outside this directory. Every artifact renders to the same ConfigMap name, so the engine's mounted
volume follows the current contents without a rollout ([how the engine reads it](../../newsletter/docs/content-config.md)).

The controllers bootstrap the empty target. The settings applier can read and patch only that named ConfigMap.
This source accepts the settings workflow on main alone. It cannot replace a service release or delete the ConfigMap.

## Access

Upstream's install makes kustomize-controller a cluster administrator. Here neither controller holds a cluster-wide
grant: both watch `flux-system` alone, and kustomize-controller applies a release only as the ServiceAccount its
`Kustomization` names (`flux-impersonation`), which holds the few kinds its own namespace needs. Fleet's observer may
list the sources and `Kustomization`s (`flux-observer`), and in every namespace the Deployments, CronJobs, Pods and what
they use ([observer.yaml](controllers/observer.yaml)); it reads no Secret or log and writes nothing. Adding a service in
another namespace adds its ServiceAccount, Role and binding to `access.yaml`.

A service artifact counts only with a Sigstore attestation of `.github/workflows/deploy.yml` on `main`, the one
`actions/attest-build-provenance` pushes beside it. Another workflow's attestation, another branch's or none leaves the
running release as it is.

## Removing a service

A service that goes leaves `releases/`, and [`releases/removed.toml`](releases/removed.toml) names its `Kustomization`
and `OCIRepository` with the reason. The next [apply of `releases`](#installing-and-changing-it) deletes them: Flux first
deletes what the service's last release holds, and nothing else. The claim on its data, if it has one, is an entry of a
later change, once the data is proven elsewhere. The files stay on the host only where the volume's reclaim policy is
`Retain`, as that of the static ones is; a claim on K3s's own `local-path` class takes its volume and its files with it. An entry goes in the next change after its apply.

## A failed release

Flux does not go back to an earlier release by itself: a Deployment that does not get ready keeps the
`Kustomization` not ready, Deploy's job for that service fails after its time and Home shows it. The next artifact
replaces a stuck one at once. To go back, revert the commit.

An admission controller may hold a template update while a workload is busy. A Ready condition carrying a
workload-specific `_RELEASE_LOCKED` code appears as starting, without counting a failed delivery. Flux retries on
its configured interval. Source verification failures continue to count as refusals. The observer exports the
resulting state only and never the admission message.

`kubectl -n flux-system get ocirepositories,kustomizations` says what Flux last took and applied. Fleet lists both
controllers under the platform (`flux-source`, `flux-kustomize`), and each `Kustomization` that carries the workload
label as a job of its app (`<name>-delivery`), whose failure Home reports like a failed CronJob's
([observer](../../fleet/docs/observer.md)). Every new one carries that label and its app's `app.kubernetes.io/part-of`.

## K3s

The host's K3s is upgraded by K3s's own upgrade image, [`rancher/k3s-upgrade`](https://github.com/k3s-io/k3s-upgrade),
run once per version by the Job in
[`platform/k3s/platform/host-upgrade`](../k3s/platform/host-upgrade/k3s.yaml): it replaces the binary and restarts
K3s, while running containers stay up; the API server is away for under a minute. A host that already runs the version
is left alone, and an older version is refused. The Job travels in the platform's release and has its own
`Kustomization` (`k3s`), so an upgrade that fails holds nothing else.

This is the one workload that holds the host as root, so it has a namespace of its own. The ServiceAccount Flux applies
it as may write Jobs there and nothing else, and [the namespace's policy](controllers/host-upgrade.yaml) admits only
K3s's upgrade image, by digest, running its own `upgrade`.

To move K3s, change the version in [`versions.json`](../versions.json) (its binary's checksum is the install's) and the
Job's image tag and digest together, one minor at a time; `//platform/tests/flux:test_flux` refuses one without the
other. Before the change merges, the [Clean VPS drill](../../tools/vps-bootstrap/drill/README.md#k3s-upgrade) installs
the version before it on a throwaway machine and lets the Job move that machine. There is no automatic way back: a
version that turns out bad is replaced by the next patch.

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
[`deploy-flux`](../../.github/actions/deploy-flux/action.yml) and the
[settings workflow](../../.github/workflows/settings.yml), and apply `controllers` as above.
`//platform/tests/flux:test_flux` holds the rendered result to what this page says.
