# One ESLint for every app, at one strength per kind

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- Tasks' UI moved from its untyped `recommended` config onto the `web` preset (type-aware, hooks, jsx-a11y); its
  service worker keeps plain JavaScript with service-worker globals. 592 old findings frozen in its
  `eslint-suppressions.json` (mostly untyped JSON reads in tests).
- Model Router's Worker moved from its own copy onto the `worker` preset (`strictTypeChecked`); 120 old findings frozen
  (70 non-null assertions).
- No app installs ESLint any more: 22 `package.json` files and the new-app template drop `eslint`, `@eslint/js` and
  `typescript-eslint`; `worker_package` and `web_package` lose their `eslint` argument, and every `eslint_test` runs the
  root's ESLint. The preset re-exports `globals`.
- `test_lint_coverage.py` now also fails when an `eslint.config.js` imports anything but `tools/config/eslint.mjs`, or
  when a `package.json` other than the root's (and the website's, which keeps Next.js's own config) lists an ESLint
  package.

## Checks

- All 73 lint tests, the lint self-test and `//tools/new-app:new_app_test` pass locally; `pnpm install
  --frozen-lockfile` accepts the regenerated lockfile.
