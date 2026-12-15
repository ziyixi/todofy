# The notebook environment gains the scikit-learn estimators

Branch: claude/project-thread-ysef6h
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- The `notebook` dependency group in `pyproject.toml` adds scikit-learn 1.10.0 (with threadpoolctl), locked in
  `uv.lock` with uv 0.13.14. LightGBM's scikit-learn estimators need it; the private notebooks' model cells use them.
- The private submodule pin moves to the commit that runs those cells in the locked environment; its design, tests
  and hosted-accelerator evidence are in the private repository's own handoff.

## Merge order

The private PR merges first; the pin moves to its merge commit before this branch merges.
