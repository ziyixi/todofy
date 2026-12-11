# Size and complexity ceilings for TypeScript, JavaScript and Python

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- The three ESLint presets (`tools/config/eslint.mjs`) add `complexity` 20, `max-depth` 4, `max-lines` 1,000,
  `max-lines-per-function` 120, `max-params` 5 and `max-nested-callbacks` 4 (test files: no function-length or
  callback-nesting limit). The 523 older findings (264 complexity, 129 function length, 75 parameters, 33 depth,
  21 file length, 1 callback nesting) are frozen in the packages' `eslint-suppressions.json`, written with
  `ESLINT_SUPPRESSIONS=all` and no other count changed.
- `tools/config/ruff.toml` adds C901 (complexity 20), PLR0915 (80 statements) and PLR0917 (5 positional parameters;
  keyword-only ones are free); the 198 older findings are frozen in `python_lint_baseline.json`.

## Next

- Split the worst offenders first (the frozen counts name them), then prune the ledgers.
