# A strictness floor for every TypeScript project

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `.github/scripts/test_tsconfig_strictness.py`: every tsconfig*.json outside the website, merged with what it extends,
  turns on the options both shared bases have (strict, noUncheckedIndexedAccess, noFallthroughCasesInSwitch,
  noUnusedLocals, noUnusedParameters, verbatimModuleSyntax, isolatedModules, erasableSyntaxOnly).
- `tsconfig_strictness_baseline.json` freezes today's gaps (14 files, 60 options; most in Mail Hero's Worker and UI, the
  vanilla UI packages and the Model Router client). A new project must start at the floor; a gap closed later passes
  and is dropped with `--write-baseline`.

## Next

- Close the gaps one project at a time (each option is a type-check change in that project only).
