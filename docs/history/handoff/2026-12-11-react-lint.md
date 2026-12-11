# Every UI lints hooks, React Compiler rules and accessibility

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `web` preset adds `eslint-plugin-react-hooks` `recommended-latest` (rules of hooks plus the React Compiler's checks:
  render purity, refs, effects, memoization) and `eslint-plugin-jsx-a11y` recommended; `exhaustive-deps` is an error.
- `run-eslint.mjs` passes `--max-warnings=0`: a rule is an error or off, never a warning nobody reads.
- Findings frozen in each UI's `eslint-suppressions.json` (Home 23, Fleet 3, Mail Hero 13, Model Router 1, Newsletter
  console 1, planning-ui 28, Todofy 3; mostly jsx-a11y roles on interactive elements and state set during render).
  Tasks' UI keeps its own config until wave 1.5.

## Checks

- All 71 lint tests pass locally.
