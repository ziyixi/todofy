# Export shared rule checkers for private repository parity

Branch: private-rule-parity
Status: merged
Archived: 2026-12-13

## Done

- Exported reusable rule libraries and scripts so the private repository runs the exact same machine checks without code duplication:
  - `.github/scripts/BUILD.bazel`: added `doc_links_lib` and `python_types_lib`; generalized `test_python_types.py` helpers (`pinned_mypy`, `mypy_api`, `findings`, `read_baseline`, `write_baseline`) to accept explicit `pyproject.toml`, `mypy.ini`, and baseline paths.
  - `tools/config/BUILD.bazel`: exported `mypy.ini`.
  - `tools/css/check.mjs` & `tools/css/BUILD.bazel`: added `check_mjs` (`//visibility:public`, needed because Bazel `package_group` cannot name another repository) and optional manifest/baseline/source-root support for external repositories using the root `.prettierrc.yaml`.
  - `tools/web-controls/check_web_controls.py`, `test_check_web_controls.py` & `BUILD.bazel`: exported `check_web_controls.py` (`//visibility:public` for the private repository) and added `--baseline`, `--root-from-baseline`, and `--skip-mac-registry` with unit tests.
  - Updated `.github/scripts/visibility_baseline.json` (`tools/css: 1`, `tools/web-controls: 1`) for the two explicit cross-repository exports.
- Updated `private` submodule pin after merging the companion private repository PR enabling `DOCS`, `WRANGLER`, `PY-TYPES`, `CSS`, and `UI-KIT` under `@private//ci:check`.

## Evidence

- Local `bazel test @private//ci:check //tools/css:check //tools/css:lint //tools/web-controls:check //tools/web-controls:test_check_web_controls //.github/scripts:docs_test //handoff:check` all passed green.
- Local `test_visibility`, `test_rules_registry`, `test_python_lint`, `handoff_check.py`, and `private/ci/handoff_privacy.py --public-root .` all passed with 0 findings.
