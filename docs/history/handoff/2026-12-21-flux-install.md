# Install Flux on the VPS cluster

Branch: claude/project-thread-6kii5b
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

- `platform/flux/controllers`: source-controller and kustomize-controller from Flux 2.10.2, pinned by digest, without
  upstream's cluster-wide grants; `platform/flux/releases`: what they release, the KV store first.
- Private administration takes a `manifests` choice for `k3s-plan` and `k3s-apply`. The private code allows the two
  directories by their exact paths.
- Nothing releases through Flux yet. The stages after this one are in
  [flux-vps-releases](../../../handoff/flux-vps-releases.md).

## Evidence

Tried on a throwaway API server with the real controllers and the real grants (no kubelet, so no Pod ran):

- An image that CI attested with `actions/attest-build-provenance` passed `verify.provider: cosign`; the same image was
  refused when the expected workflow was another one. No separate signing is needed.
- Objects the release daemon had applied were taken over, its field manager removed; a hand edit was put back; an
  object missing from the next artifact was deleted; deleting the `Kustomization` left the workloads.
- A new artifact cancelled a health check that could not pass. A tag that does not exist yet only leaves the source
  not ready.
- The two controllers used 47 to 81 MiB together.

`//platform/tests/flux:check` holds the rendered manifests to the README.

## After release

Apply `platform/flux/controllers` through Private administration once the pinned private source allows it, then read
the two Pods' memory. `platform/flux/releases` waits for the change that makes Deploy push the KV store's artifact.
