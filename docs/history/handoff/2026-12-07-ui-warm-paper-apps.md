# Fleet, Newsletter console and Model Router on the shared look

Branch: claude/project-thread-6286of
Status: merged
Archived: 2026-12-07

## Done

- Fleet (服务器), the Newsletter console (每日简报) and Model Router (模型路由) import the shared tokens and shell
  first; each app's own variable names now point at `--pc-*`, its font, text size, content width and radii come from
  the shared scale, and Model Router moves from its sage palette to the shared warm paper and ink blue.
- Each app's masthead and tab row became the shared app bar: the app switcher in place of the name, the tabs, and
  the page's actions on the right; the tab title reads `页 · 应用`. On a phone the tabs take their own scrolling row.
- Model Router's Playground is 试运行 in the UI. The Newsletter console keeps a hidden page heading.
- `packages/ui-shell`: the app bar is 64 px on wider screens like Home's; its test keeps tabs on one line and the
  stylesheet free of colour literals.

## Next

- Todofy, Mailsort, Recall, Watch, Links, Mail Hero, Tasks (colours only), Storage and the private app.

## Evidence

- Local Bazel: each app's `web/...` tests, lint, typecheck and bundle (dist same-origin checks) passed; Playwright
  renders of the built Fleet and Newsletter console at 1280 and 390 px showed no sideways scroll.
