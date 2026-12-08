# Storage on the shared frame

Branch: claude/project-thread-6286of
Status: merged
Archived: 2026-12-07

## Done

- `@ziyixi/ui-shell` gained `switcherHtml` (also `@ziyixi/ui-shell/markup`, DOM-free): the app switcher as HTML in a
  `<details>` element, for a page a Worker writes without a framework. A test keeps its names, links and order equal
  to `mountAppSwitcher`'s. `appUrl` now always takes the page's host (`location` in a browser), and the icon paths
  moved to a DOM-free `icon-paths.ts`, so a Worker can import the data without DOM types.
- Storage's owner console inlines the shared tokens and shell stylesheets as text (Wrangler `Text` rule for `*.css`,
  esbuild's text loader in the runtime tests, a Vite plugin in the unit tests); its own variable names are aliases of
  `--pc-*`, with no literal colours left. The masthead became the shared app bar: the switcher, the tabs
  概览 · 密钥 · 活动 and 刷新 at the end. The page title follows the tab (`概览 · 存储`), the content uses the shared
  1232 px column, and Escape or a press outside closes the switcher.
- The Worker bundle budget rose from 127 to 131 KiB gzip (128.8 KiB measured) for the inlined stylesheets.

## Checks

- `//storage:check` (lint, both typechecks, unit, workerd runtime and CPU tests, bundle budget) and
  `//packages/ui-shell:check` pass locally.
- The console checked with synthetic data on desktop and phone, with the switcher open.
