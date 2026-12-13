# Record KV store public Access identities

Branch: record-kv-store-access-identities
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Recorded the public `kv-store` Access audience under `[access_audiences]` and service-token client ID SHA-256 digest under `[access_client_digests]` in `config/resources.toml`, as emitted by `infra_state.py` after `Infra apply`.
- Updated `handoff/kv-store-infra-acceptance.md` to reflect that Cloudflare Access, tunnel ingress, and baked image identity setup are complete, leaving only the VPS host directory/PVC/Secret registration and `KV_STORE_DEPLOY_ENABLED=true` rollout.

## Verification

- Local `bazel test //tools/cloud-config:all //infra:check //kv-store:check //handoff:check //.github/scripts:generated_config_test` and handoff privacy scan clean.
- GitHub Actions `CI gate`, `KV store image` publish, and matching-SHA `Personal cloud reconcile` verified green with zero drift.
