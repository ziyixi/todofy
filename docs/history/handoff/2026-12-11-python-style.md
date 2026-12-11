# One Python style, checked on every file

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `tools/config/ruff.toml` is the shared Ruff configuration (120 columns; E, F, W, I, UP, B, SIM, RUF; 3.13 target).
  The root `pyproject.toml`, Codex gateway, Todofy, proto and research-datasets extend it; jobkit gets its own
  `ruff.toml` with a 3.10 target (its syntax floor). Newsletter keeps its own, stricter configuration.
- Pyprojects with `requires-python` pin `target-version`: without it Ruff formats for 3.14 and drops the parentheses of
  `except (A, B):`, which older interpreters refuse (caught before commit).
- Every tracked Python file formatted once with its nearest configuration (layout only).
- `.github/scripts/test_python_lint.py` runs in `audit_test` with the locked Ruff (`RUFF`): format check of every file,
  per-file, per-rule finding counts against `python_lint_baseline.json` (587 frozen findings, mostly long strings,
  late imports and `zip()` without `strict`), and every configuration extends the shared one.
- `ruff_test` check runs compare with the same counts (`check_ruff.py`), so the apps' own Ruff checks stay green with
  the stronger rules; the Codex gateway and jobkit checks now use their own configurations.

## Checks

- All 14 Bazel Ruff tests and `//.github/scripts:audit_test` (712 tests) pass locally; a planted unused import fails
  the jobkit check, an unformatted file fails the audit.
