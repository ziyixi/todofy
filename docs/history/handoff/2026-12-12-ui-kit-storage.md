# The component library on Storage's console: no browser controls left

Branch: claude/project-thread-wdu6nt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Storage's server-written console inlines `@ziyixi/ui-kit/kit.css` after the tokens and the shell. Its choices are
  the kit's markup, written by its script's `seg` and `kitSwitch`: a namespace's 档位 and a new key's 权限 are the
  kit's segmented control (`.pc-seg`, the key's access in a hidden form field), and 按清单清理 is the kit's switch
  (`.pc-switch`). A refused tier or cleanup change shows the stored state again.
- The console's own radio and check-box rules are gone. kit.css keeps a segmented option and a switch as they are
  under an app's page-wide `button:hover` rule.
- Rule UI-KIT's ledger is empty: no app draws the browser's own selects, date boxes, check boxes, radios or
  confirmation windows any more.
- The new-account drill went red after the kit's first PRs and is green again: kit.css, planning-ui and Tasks web
  order their selectors by specificity (`//tools/css:check`), and the drill regenerates the dashboard's desired state
  after `cloud`'s export as `docs/rebuild.md` step 3 does, so the site's Worker, which gains its ACCESS_AUDIENCE only
  in a new account's export, no longer leaves `drift-desired.json` out of date.

## Checks

- `//storage:check`, `//packages/ui-kit:check`, `//ui/web:all` and `//tools/web-controls/...` on the branch.
- Screenshots of the console's namespaces and its key form at 1440 and 390 dark, from the page and script extracted
  from `src/ui.ts` with a synthetic overview.
- The full suite on the PR's `CI gate`, and the new-account drill on the branch.

## Next

The rest is in `handoff/ui-kit-followup.md`: the docs site's Access application, then ui-dom's display components and
the apps' text boxes on the kit's markup.
