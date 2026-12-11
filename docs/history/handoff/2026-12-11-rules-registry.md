# One registry for every machine-checked rule

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `tools/rules/rules.toml` registers 17 rules (RULES, ISOLATION, SHARED-CODE, VISIBILITY, TS-FLOOR, LINT-COVERAGE,
  LINT-TS, FORMAT-TS, CSS, PY-STYLE, PY-TYPES, SIZE, WORKFLOW, DEPENDENCIES, WRANGLER, PLATFORM, HANDOFF): for each its
  one-line rule, the files that define it, the checks that enforce it, the ledgers that freeze older findings and the
  fix command.
- `.github/scripts/test_rules_registry.py` (in `//.github/scripts:audit_test`) keeps it true: every config and check
  path exists, at least one check of each rule names it as `rule <ID>` (failure messages of the lint runners, docstrings
  of the unittest modules), every tracked `*_baseline.json` and `eslint-suppressions.json` belongs to a rule and every
  ledger pattern matches a file, and AGENTS.md cites every id as `[规则 ID]` and nothing else.
- AGENTS.md: the lint, format, type, size and workflow details moved out of the isolation bullet into a section
  "机器检查的规则" that keeps only the why and what no machine checks; the ledger principle (counts only fall, never
  record a rise, `ESLINT_SUPPRESSIONS=all` only for a new rule or package) is stated once.
- The ESLint runner, the CSS check and the per-app Ruff check print the rule ids on failure.

## Next

- New rules: a check first, then an entry, then the AGENTS.md citation.
- Rules without a check yet (for example the comment on each new workflow permission) stay prose in AGENTS.md.
