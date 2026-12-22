# VPS services on the service kit

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- A VPS service's release is written from its `app.toml`: `[deployment]` says how the program runs, and
  `tools/service-catalog/catalog.py` writes `platform/k3s/<app>/` and `platform/flux/releases/<app>.yaml`
  ([guide](../../service-kit.md#releasing-to-the-vps)). The KV store and the Codex gateway use it, and their hand-written
  manifests are gone. `test_vps_release` holds what a release may contain.
- What changed in the cluster: the KV store's timed jobs also get the namespace settings its server has, two job deadlines
  moved to round values (2100 to 1980 s, 1200 to 1260 s), and the gateway's volume is called `data`. The rest is the same
  objects, compared field by field.
- The Codex gateway has fault tests: the real gateway with a stand-in for the Codex app server that hangs, refuses, dies or
  answers rubbish. They found that a few turns waiting for a model used up the threads that answer everything else, the
  login check and closing a session included. It has 256 threads now.
- `worker_service`, `vps_service` and `service_test` work from the private repository.

## To do

- The Newsletter: its fault tests, its release from `app.toml`, and one macro for the image steps it shares with the gateway.
- The lists that still name each VPS service by hand (`tools/flux-release/release_identity.py`, `tools/cloud-release`,
  `tools/deploy-state/desired.py`, the CI and Deploy jobs) from `app.toml`, so that `tools/new_app.py` can write a VPS service.

## After the release

- Flux reports both releases ready at the new commit; both programs answer `/healthz`; the KV store's next backup job
  succeeds; the next daily Newsletter's model calls run through the gateway.
