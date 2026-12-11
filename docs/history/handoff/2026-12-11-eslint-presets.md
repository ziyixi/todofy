# Every app's lint calls one shared preset

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `tools/config/eslint.mjs` holds the lint presets: `worker` (strict type-checked: Workers, packages, tools) and `web`
  (type-checked UI rules, plus a ban on raw HTML: `dangerouslySetInnerHTML` and `innerHTML`/`outerHTML` assignments).
  Both lint the config file and Node `scripts/**/*.mjs` / `test/**/*.mjs` without type information.
- 20 `eslint.config.js` files call a preset in one line; Home's Worker keeps its runtime-test clock rule and Tasks' Worker
  its runtime-test exception as extra objects. The new-app template calls `worker`.
- `eslint_test` puts `//tools/config:eslint_preset` in every lint's inputs. The presets import `@eslint/js`, `eslint`
  and `typescript-eslint` from the root `package.json`; `eslint-plugin-react-hooks`, `eslint-plugin-jsx-a11y` and
  `prettier` are root dev dependencies too, for the next steps (catalog entries added for the two plugins, both
  already in the lock through the website).
- `test_app_isolation` lets an app's `eslint.config.js` import `tools/config`, like its tsconfig may extend it.

## Unchanged

- Rule strength per app: Model Router's Worker and Tasks' UI keep their own configs (recommended rules) until their
  findings are fixed; every other app lints exactly as before.

## Checks

- All 23 app lints and `//tools/bazel/lint/test:check` pass locally; a planted `any` fails Storage's lint, so the
  preset's rules run. `//.github/scripts:audit_test`, `docs_test`, `//tools/new-app:new_app_test` and the handoff
  check pass.
