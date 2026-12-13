# Print machine Access application AUD notices in infra_state

Branch: print-machine-access-aud-notices
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Extended `access_app_notices` in `infra/scripts/infra_state.py` to also print missing or changed `[access_audiences]` entries for machine Access applications listed in `CLIENT_DIGEST_OUTPUTS` (such as `kv-store`), matching `tools/cloud-config/cloud_profile.py`'s requirement that every recorded `access_client_digests` key also appear in `access_audiences`.
- Added a unit test in `infra/tests/test_infra_state.py` covering missing, changed, matching, and malformed machine AUD notices.
- Updated `infra/README.md` (`## Outputs`) to document `kv_store_client_digest` and the machine `access_aud` notice behavior.

## Verification

- Local `bazel test //infra:check //handoff:check` and privacy scan clean.
- GitHub Actions `CI gate` passed before merge.
