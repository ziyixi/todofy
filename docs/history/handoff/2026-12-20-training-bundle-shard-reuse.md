# Content-addressed training bundle shard reuse

Branch: feat/training-bundle-shard-reuse
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Added `packages/research-datasets/src/research_datasets/training_reuse.py` implementing opt-in whole-bundle exact reuse and causal temporal-prefix 2-way streaming merge for `build_server_training_bundle(..., prior_bundle=..., reuse_index_out=..., reuse_tail_sessions=120)` while preserving `bundle.json` schema and frozen 2.8.4 contract unchanged.
- Added `compute_features` and `_preloaded_anchors` options to `materialize()` so verified historical sessions skip redundant feature-group and label recomputation.
- Added unit tests in `packages/research-datasets/tests/test_training_reuse.py` covering whole-bundle reuse, cross-week prefix reuse bitwise equality with cold builds, historical mutation invalidation/truncation, recipe changes, and corrupted prior shard fallback.
- Documented the opt-in reuse parameters in `packages/research-datasets/README.md`.

## Verification

- Local Bazel suite (`//packages/research-datasets:check`, `//.github/scripts:audit_test`, `//.github/scripts:docs_test`, `//tools/handoff:handoff_check_test`, `//tools/handoff:private_name_contract_test`).
