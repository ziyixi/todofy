# Todofy on the shared look, and the shared night scheme

Branch: claude/project-thread-6286of
Status: merged
Archived: 2026-12-07

## Done

- `packages/ui-tokens`: an opt-in night scheme. A page with `data-color-scheme="auto"` on `<html>` follows the system's
  dark setting; every semantic token has a night value, and the token test measures words at 4.5:1 and marks at 3:1
  on the night grounds too. Pages without the attribute stay light.
- Todofy (邮件 › 摘要) imports the shared tokens and shell; its own variable names point at `--pc-*` (its own dark
  palette is gone; it opts in to the shared night scheme, so the owner keeps a dark Todofy).
- The 220 px left sidebar became the shared app bar from 720 px: the app switcher, then six tabs (关注 with its count,
  事件, 日报, 预算, 健康, 设置). On a phone the bottom bar (关注, 事件, 日报, 更多) stays. The content width is the
  shared 1232 px; the browser tab reads `页 · 邮件 › 摘要`.

## Next

- Mailsort, Recall, Watch, Links, Mail Hero, Tasks (colours only), Storage and the private app; then the mail suite's
  shared tab row and the site-wide night scheme.

## Evidence

- Local Bazel: `//packages/ui-tokens:check` and `//todofy/web/...` (15 tests incl. typecheck) passed; the bundle built
  under its JS budget. Playwright renders of the built UI at 1280 and 390 px, light and dark, showed no sideways
  scroll and no console errors.
