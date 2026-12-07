# Mailsort, Recall, Watch and Links on the shared look

Branch: claude/project-thread-6286of
Status: merged
Archived: 2026-12-07

## Done

- Mailsort (邮件 › 分拣), Recall (浏览记录), Watch (网页监视) and Links (短链接) import the shared tokens and shell
  first. Their own variable names point at `--pc-*`; their own dark palettes are gone and each page opts in to the
  shared night scheme, so dark mode stays. The shared body text (15 px) sits on `body`, so rem stays 16 px.
- Each header became the shared app bar: the app switcher in place of the name, then the tabs (Links: the search box),
  and the status line or the page's action on the right. On a phone the status line, the tabs or the search box take
  their own row. Content stays in the narrow column (`--pc-content-narrow`, 768 px) under the full-width bar.
- Watch: the tabs are 变化, 监视 and 运行 (was 健康); 添加 is the bar's action, not a tab, and the watches page drops
  its own duplicate button.
- Recall's hour-grid fills move to 20, 35, 45, 85 and 100 % of the new accent so every numeral stays at 4.5:1, light
  and night.
- The browser tab reads `页 · 应用`. JS budgets: Mailsort 70 KiB, Recall 68 KiB, Watch 60 KiB (the shared switcher adds
  about 3 KiB each); Links stays at 45 KiB.

## Next

- Mail Hero, Tasks (colours only), Storage and the private app; then the mail suite's shared tab row and the site-wide
  night scheme.

## Evidence

- Local Bazel: each app's `web/...` tests, lint and typecheck passed; bundles built under their budgets (Mailsort
  65.6, Recall 63.8, Watch 55.6, Links 41.9 KiB gzip). Playwright renders of each built UI at 1280 and 390 px, light
  and dark, showed no sideways scroll.
