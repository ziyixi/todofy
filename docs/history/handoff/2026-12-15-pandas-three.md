# pandas 3 for every Python package

Branch: claude/project-thread-ysef6h
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: dependencies

## Done

Owner 2026-12-15: every package goes to its newest version; notebook runs install the repository's locked environment
([archive](2026-12-15-notebook-environment.md)), so nothing is held back for a notebook
runtime's own packages.

- Root constraint `pandas==3.1.2` (was 2.3.3); `uv.lock` re-locked (pandas 3 no longer needs pytz).
- Research SDK 2.11.0 requires pandas 3.1 and keeps its frames stable under pandas 3 (README "2.11.0 pandas 3"):
  per-cell code reads text cells through `cells.object_cells` (missing text as None), as-of join keys are objects on
  both sides (`merge_asof` refuses `str` against `object`), datetime outputs stay in nanoseconds, fundamental feature
  text columns are `str` whatever their rows hold, family reads no longer turn `str` columns into objects holding NaN,
  cached anchors keep `asset_id` as objects, and in-place arithmetic on arrays pandas hands out read-only is gone.
  Feature-group builder sources are untouched, so operator hashes and frozen goldens are unchanged.
- Tests follow pandas 3 semantics: the reference oracle builds nanosecond datetimes and `str` text columns, and
  compares records with missing text as None.
- Private gitlink: the private applications' pandas 3 fixes, at the private repository's merge commit (its archived
  handoff).

## Evidence

- SDK suite on pandas 3.1.2 (Python 3.14): every module passes.
- Local Bazel run of every pandas-dependent target on pandas 3.1.2: all pass except two private tests that fail the
  same way on pandas 2.3.3 or only as root in this container.

## Merge order

The private PR merges first; this branch then pins its merge commit. Afterwards the private training environment pins
SDK 2.11.0 at this PR's merge commit (private repository).
