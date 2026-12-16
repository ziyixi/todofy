Branch: agy/sdk-server-bundle-tail-cache
Status: merged
Updated: 2026-12-16
Archived: 2026-12-16
Area: research-datasets

# Research Datasets 2.11.1 — Server-Cached Prospective Tail & Strict Bundle Reuse

## Summary

Fixed a silent fallback in `packages/research-datasets` (`2.11.0` -> `2.11.1`) where appending a single-session prospective tail anchor (`append_final_anchor`) could drop a sparse feature column that was all-NaN on that single day in `build_tier1_features`, causing `set(tail_x.columns) == set(x_df.columns)` to fail and silently set `loaded_from_server = False`, discarding the precomputed server training bundle and triggering a full historical `materialize()` rebuild on the client.

## Changes

- `packages/research-datasets/src/research_datasets/materialize.py`: added internal `_preloaded_fund_store` and `_preloaded_event_store` hooks so server-side bundle builds can materialize a single prospective tail session in seconds without rebuilding stores, and ensured `stores_dir` exists before writing cached labels.
- `packages/research-datasets/src/research_datasets/training_tail.py`: added Zstd parquet serialization/loading for server-precomputed `prospective_tail` shards (`anchors`, `x_tier1`, `labels`, `raw_missing`), explicit `validate_tail_alignment`, and `RESEARCH_DATASETS_REQUIRE_SERVER_BUNDLE` enforcement.
- `packages/research-datasets/src/research_datasets/training.py` & `client.py`:
  - Added `preserve_columns` to `build_tier1_features` so single-day tails stay aligned to the server bundle's column schema even when sparse columns are all-NaN on that day.
  - Added `prospective_next_session` to `build_server_training_bundle` to emit optional `prospective_tail` shards without changing historical shard bytes.
  - Added `require_server_bundle` / `RESEARCH_DATASETS_REQUIRE_SERVER_BUNDLE=1` to forbid any fallback to local cold or tail `materialize()` (raising `DatasetError("TRAINING_BUNDLE_REQUIRED", ...)` immediately), and replaced silent `loaded_from_server = False` fallback with `DatasetError("TRAINING_BUNDLE_TAIL_MISMATCH", ...)`.
- Bumped `research-datasets` version to `2.11.1`, updated `packages/research-datasets/README.md`, and added unit tests in `packages/research-datasets/tests/test_sdk_v29.py`.

## Verification

- `bazel test //packages/research-datasets:check` (`30/30` passed, including `ruff_check_test`, `ruff_format_test`, `clock_reads_test`, and new `ProspectiveTailCacheTests`).
- `bazel test //.github/scripts:audit_test //.github/scripts:docs_test` (all passed).
- `python3 private/ci/handoff_privacy.py --public-root .` (0 findings).
