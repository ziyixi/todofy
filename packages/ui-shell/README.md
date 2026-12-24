# UI shell

The parts of the Personal Cloud frame every owner UI shares: the plain-TS apps mount them, the React apps draw them
(`@ziyixi/ui-shell/react`), all from the same data. Draws only with [`@ziyixi/ui-tokens`](../ui-tokens/README.md).

```tsx
import '@ziyixi/ui-tokens/tokens.css'
import '@ziyixi/ui-shell/shell.css'
import { SuiteBar } from '@ziyixi/ui-shell/react'
import { hashRoute } from '@ziyixi/ui-shell'

<SuiteBar app="fleet" route={hashRoute(window.location)}>
  <button type="button">刷新</button>
</SuiteBar>
```

- **Suites** (`src/suite.ts`): apps on several hosts that do one job share one name and one tab row. 邮件 is Mail Hero,
  Todofy and Mailsort; 阅读 is Newsletter console, Books, Watch and Recall; 个人控制台 is Home, Fleet, Model Router and
  Storage.
  Each app keeps its host, bundle and API, and every earlier address keeps working: what it draws are links, a page on
  the same app as a route it follows itself, one on another app as its full address in the page's zone. `SUITES` lists
  each tab and, for a tab of several pages, the pages; `suiteNav(app, route, location)` marks where an address belongs
  and gives the browser tab's title (`页 · 页签 · 套件`). Each app's tests check that it serves every page listed on it.
- **The suite's bar** (`SuiteBar` in React; `mountSuiteBar({ app, route, go })` for a plain DOM app, whose `paint()`
  moves the marks after a route change): the switcher, the tabs, the page's own status and actions at the right end, and
  the current tab's pages in a slim row under the bar. The marks move without redrawing the links, so a tab chosen by
  keyboard keeps the focus. On a phone the tabs are a bar at the bottom, and a toast stands above it. In React, `count`
  (`path`, `many`, `words`) puts a number beside one of the app's own pages and beside the tab that holds it; 0 puts
  none.
- **App switcher** (`mountAppSwitcher`, `AppSwitcher` in React; an app outside the suites mounts it in its own bar):
  the name of the current suite, or of the app itself, as a button. It opens one short list in two parts, both in the
  order of the owner's groups (做事, 邮件, 信息, 钱, 平台: an app's `domain`). A row with its mark is a suite or an app
  opened every day. Under a line, 更多 is plain words side by side: the apps opened now and then
  (`[platform.switcher] more = true`), the component site, and the owner's public site, which opens in a new tab because
  nothing there leads back. The current one is marked; Enter, Space or the arrows open the list, the arrows and Home/End
  move, Escape and Tab out close it. A new app starts under 更多, so the rows stay few.
- **The open window in the address** (`useHash`, `go`, React): a page whose hash names what is open.
- **App list** (`src/apps.ts`, its rows written from each app.toml by `python3 tools/service-catalog/catalog.py`): one
  name per app (the name Home uses), its group, icon and hue (its app.toml `domain` and its entry's `icon` and
  `accent`) and its subdomain and owner path. A page builds the link from its own zone (`appUrl(app, location)`, or the
  request URL on a server), so no absolute URL enters a bundle and the apps' same-origin dist checks still hold.
  `.github/scripts/test_ui_shell_apps.py` checks every line against app.toml and the Worker's Custom Domains, and
  that every Home app tile has a line. Rows carry the app's `[platform.switcher] order` and are listed by group, then
  order; `more` and `site` (a public page) say how the switcher shows one.
- **Private rows** (`src/rows.ts`, `src/inject.ts`, `src/page.ts`): the private apps are never named here or in any
  bundle. Home makes their rows from the private catalogue (its `ShellApps` entrypoint); every owner page's Worker
  binds it as `SHELL` and writes the answer into the page it serves, one `<meta name="pc-shell-apps">` before
  `</head>` (`withShellApps(response, env.SHELL)`, or `shellAssets(env.ASSETS, env.SHELL)` for a front door that takes
  an assets binding). The page checks every field
  (`shellAppRows`: known group, icon and hue, a subdomain and a path, no public id or name, all or nothing), keeps the
  last list it saw for a load without one, and `mountAppSwitcher` merges it with the public list; a private app is
  always a row, never under 更多. A private app's own
  page passes its generated rows as `extra`. The Worker keeps Home's answer five minutes per isolate and serves the
  page unchanged when Home is slow or fails; for a page a browser opens, it asks Home while the page is read.
  `.github/scripts/test_ui_shell_apps.py` fails when a switcher app's Worker does not bind or write the rows, or when
  Home allows an icon or accent the switcher cannot draw. A Worker whose page needs another of Home's answers keeps it
  and writes it the same way (`keptAnswer`, `withPageMeta`).
  `shellAssets` also answers 404 for a file under `assets/` that the Worker does not have. The asset layer answers it
  with the page, and in the seconds of a release a browser would get that in place of a script (the page then loads
  itself again, once: `packages/offline-shell`).
- **Styles** (`shell.css`): `.pc-chip` (an app's icon on its hue, the only place a hue appears), the switcher,
  `.pc-suite` with `.pc-appbar` / `.pc-tabs` (at most six tabs; actions are buttons, not tabs) and `.pc-subtabs` /
  `.pc-subtab` for a tab's pages under the bar (the current one a filled pill). The bar stays at the top of the page.
- **One place for the switcher.** The bar is as wide as the window, whatever the page's own width, so going from app to
  app the switcher does not move; an app sets no edge, padding or height of its own on it. `ui_check` measures the place
  in every app at both widths. 任务 has the switcher in its side column (`"switcher": "own"` in its ui_check.json).

Run `bazel test //packages/ui-shell:check` for acceptance and `bazel build //packages/ui-shell` for the package.
