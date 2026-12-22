# Flux releases

How Deploy releases a VPS service through [Flux](../../platform/flux/README.md). The Codex
gateway and the KV store release this way; the [release daemon](../vps-release/README.md) still releases the Newsletter
engine and the Platform runtime.

[`deploy-flux`](../../.github/actions/deploy-flux/action.yml) runs one release, in this order:

1. `prepare_release.py` checks that main's CI passed at the commit and that no newer one was released, and writes the commit,
   the image digest and the request into the `release.properties` of `platform/k3s/<unit>`, checked out at that commit.
   The manifests' own `kustomization.yaml` puts them where they belong.
2. `removals.py` compares the release that is out with this one. Flux deletes an object the new manifests no longer hold,
   so each one that goes must be named in `platform/k3s/<unit>/removed.toml` (`"<Kind>/<name>" = "<why>"`); otherwise
   the release stops with `FLUX_REMOVAL_UNDECLARED`, and a manifest that only went missing deletes nothing. Drop the
   entry once the object is gone.
3. The Flux CLI pushes that directory to the platform package as `release-<unit>-<commit>`, the workflow attests it, and
   only then the tag Flux reads, `release-<unit>`, moves to it.
4. `observe.py` waits up to 20 minutes for the status API to report the new Pod (50 for the Codex gateway, whose
   old Pod first finishes its open conversations), and writes the receipt
   [`vps_record.py`](../cloud-release/vps_record.py) records.

A release that does not get ready fails step 4; Flux keeps trying, the next Deploy run releases the commit again after
its backoff, and a revert on `main` goes back.

To add a service: a directory `platform/k3s/<unit>` like the KV store's, its two objects in
[`releases.yaml`](../../platform/flux/releases/releases.yaml), its name in `prepare_release.py` `UNITS`, and a Deploy job
that uses the action.

```sh
bazel test //tools/flux-release:check
```
