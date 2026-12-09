# Support mid-period final anchor in research-datasets and pin private UX and gate updates

Branch: feat/sdk-final-anchor-and-private-sync
Status: merged
Archived: 2026-12-09

## Done

- `packages/research-datasets`: added opt-in `include_final_session: bool = False` through `sample_positions`,
  `signal_positions`, `build_candidates`, `materialize`, `load_training_bundle`, and `Dataset.training` so mid-period
  prospective runs can append the final frozen trading session via the existing `append_final_anchor` fast path without
  changing default historical sampling.
- `tools/bazel/js-deps/package.json` & `pnpm-lock.yaml`: exposed existing catalog packages `d3-shape` and
  `@types/d3-shape` to Bazel JS targets.
- Pinned the `private` gitlink to the private commit implementing console UI improvements and stricter weekly release
  gates; details remain in the private repository's archived handoff.

## Verification

- `//packages/research-datasets:check` (all Python test targets + ruff check/format) passed locally.
- Affected private application web, collector, browser/a11y, and worker budget Bazel test suites passed locally.
- Post-merge verification waits for green `CI and deploy`, `Private lane`, and same-SHA `Personal cloud reconcile` with
  zero drift.
