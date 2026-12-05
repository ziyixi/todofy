# Research SDK 2.9.0: return panels, residual labels, causal splits and opt-in features

Branch: claude/project-thread-ddvw2i
Status: in-progress
Updated: 2026-12-04

## Done

- `packages/research-datasets` moves to 2.9.0 (`pyproject.toml`, `constants.py`, the wheel version in `BUILD.bazel`,
  the version line of the root `uv.lock`). The README has a 2.9.0 section.
- New, all opt-in:
  - `risk.py`: `daily_returns_panel` (benchmark in column 0, missing days marked, never zero-filled) and a causal
    Yang-Zhang volatility from the stored daily bars.
  - Multi-horizon residual labels and same-unit residual volatilities in `labels.py`, requested with
    `residual_horizons` and computed on the client from the frozen bundle.
  - `splits.py`: `causal_train_mask` (per-horizon exit plus embargo), staggered non-overlapping folds and label
    uniqueness weights, also exported from `training`.
  - A raw missingness mask and per-column summary on training views, and raw diagnostics computed on read.
  - Two feature groups outside the default recipe: an embedding-peer relative group and an opportunistic insider
    group that uses only reporting-owner identifiers and normalized roles.
  - A diagnostic for the mix of extraction models in the event data.
- Unchanged, and pinned by a golden test captured from 2.8.4: the default recipe text and SHA-256, the server training
  bundle's column sets and metadata, every existing group builder (operator hashes), and the columns of a view built
  without the new arguments.

## Remaining

- Branch CI, review fixes and merge.
- The private application pins the new SDK in a later, separate pin.

## Merge order

- This pull request changes no private code, but the SDK is compiled into the private application's image, so its
  merge is a full private release. It merges on a weekday, outside Saturday 17:00 to Sunday 06:00 PT, when no
  collection job runs.
- The private pin that moves notebooks to this SDK follows it.

## Evidence

- Direct SDK unittest runs and `//packages/research-datasets:check` pass locally; the golden compatibility test
  passes against the 2.8.4 capture.

## After release

- The `main` run's private release passes and the same-SHA `Personal cloud reconcile` is green.
- The next scheduled weekly run reads the same default recipe and bundle as before.
