# A type check for every Python file

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `.github/scripts/test_python_types.py` (in `//.github/scripts:audit_test`, which now depends on the pinned
  `@python_deps//mypy` and runs it in process) checks every tracked Python file outside Newsletter with
  `tools/config/mypy.ini`: `disallow_untyped_defs` and `disallow_incomplete_defs` (dropped for `test_*.py` and
  `conftest.py`), `strict_equality`, `warn_unused_ignores`, `warn_redundant_casts`.
- Files are grouped by import root (the nearest directory above a file without `__init__.py`); each group runs with the
  other roots of its top-level directory on `MYPYPATH`, never an ancestor or descendant root (that would give a file two
  module names). A single whole-repository run is impossible: test modules share names across apps.
- `--no-site-packages`: third-party imports are Any, so the counts are the same locally and under Bazel (checked).
- 1,851 older findings in 201 files frozen in `python_types_baseline.json` (847 unannotated functions, 255
  attr-defined, 182 arg-type, 95 assignment, 95 index, 81 return-value, ...). The audit takes about 15 s longer.

## Next

- Burn the frozen counts down, app by app; Newsletter's stricter settings are the target.
- Later: give the check the locked third-party packages (Bazel deps) so their types count too.
