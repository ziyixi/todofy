# Flux releases

How Deploy releases a VPS service, an app whose `app.toml` says `target = "vps"`, through
[Flux](../../platform/flux/README.md).

The private publisher uses `//tools/flux-release:delivery_cli` from the checked workspace root.
It supplies one stage name on stdin. The client reads only that stage from the configured HTTPS origin,
validates the generated response type and returns a bounded state and optional registry digest to its
caller. Transport failures and absent stages have distinct exit codes. No stage or controller message
is written to workflow logs.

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
4. `observe.py` waits up to 20 minutes for the status API to report the new Pod (50 for Newsletter and the Codex
   gateway, which finish their running work before they stop), and writes the receipt
   [`vps_record.py`](../cloud-release/vps_record.py) records. A new Pod whose program still ends five minutes after it
   first did fails the release at once (`RELEASE_DOES_NOT_START`): the releases behind it wait no longer.

A release that does not get ready fails step 4; Flux keeps trying, the next Deploy run releases the commit again after
its backoff, and a revert on `main` goes back.

After a green `main` and once a day, Personal cloud reconcile runs `compare.py`: it names a service whose running Pod is
not the release its own objects name. Flux puts such a service back by itself, so nothing here repairs it. It gives a
service that is being replaced up to 50 minutes (matching `observe.py`), but does not wait for one that is not there and
has no release on record (`releases.json` of the [deploy-state](../deploy-state/README.md) branch): a new service's first
release may still be under way or waiting for a retry. It is printed as `VPS_WORKLOAD_UNRELEASED` and is no drift.

To add a service: `[deployment]` in its `app.toml`, which its manifests, its Flux release and its CI and Deploy jobs are
written from ([Releasing to the VPS](../../docs/service-kit.md#releasing-to-the-vps)).

```sh
bazel test //tools/flux-release:check
```
