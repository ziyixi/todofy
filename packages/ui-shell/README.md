# UI shell

The parts of the Personal Cloud frame every owner UI shares, framework-free so the React apps and the plain-TS
apps use one implementation. Draws only with [`@ziyixi/ui-tokens`](../ui-tokens/README.md).

```ts
import '@ziyixi/ui-tokens/tokens.css'
import '@ziyixi/ui-shell/shell.css'
import { mountAppSwitcher, appName } from '@ziyixi/ui-shell'

const unmount = mountAppSwitcher(document.querySelector('.brand')!, { current: 'watch' })
document.title = `变化 · ${appName('watch')}`
```

- **App switcher** (`mountAppSwitcher`): the current app's chip and name as a button in the app's own bar, in the
  place its name was. It opens every owner app by group (日常, 研究, 运维) with the current one marked; Enter, Space or
  the arrows open it, the arrows and Home/End move, Escape and Tab out close it. A React app mounts it from an
  effect on an empty element and returns the unmount function as the cleanup.
- **Server-written switcher** (`switcherHtml`, also `@ziyixi/ui-shell/markup`, which needs no DOM): the same switcher
  as HTML inside a `<details>` element, for a page a Worker writes without a framework (Storage, which passes the
  private rows as `extra`). It opens and
  closes without a script; the page's script adds Escape and an outside press. Links are built from the request's
  host. A test keeps its names, links and order equal to `mountAppSwitcher`'s.
- **App list** (`src/apps.ts`): one name per app (the name its bar, tab title and Home use), its group, icon and hue
  (equal to its app.toml entry `icon` and `accent`) and its subdomain and owner path. A page builds the link from
  its own zone (`appUrl(app, location)`, or the request URL on a server), so no absolute URL enters a bundle and the apps' same-origin dist checks still hold.
  `.github/scripts/test_ui_shell_apps.py` checks every line against app.toml and the Worker's Custom Domains, and
  that every Home app tile has a line. Rows carry the app's `[platform.switcher] order` and are listed by group, then
  order.
- **Private rows** (`src/rows.ts`, `src/inject.ts`, `src/page.ts`): the private apps are never named here or in any
  bundle. Home makes their rows from the private catalogue (its `ShellApps` entrypoint); every owner page's Worker
  binds it as `SHELL` and writes the answer into the page it serves, one `<meta name="pc-shell-apps">` before
  `</head>` (`withShellApps(response, env.SHELL)`, or `shellAssets(env.ASSETS, env.SHELL)` for a front door that takes
  an assets binding, or `privateShellApps(env.SHELL)` as `switcherHtml`'s `extra`). The page checks every field
  (`shellAppRows`: known group, icon and hue, a subdomain and a path, no public id or name, all or nothing), keeps the
  last list it saw for a load without one, and `mountAppSwitcher` merges it with the public list. A private app's own
  page passes its generated rows as `extra`. The Worker keeps Home's answer five minutes per isolate and serves the
  page unchanged when Home is slow or fails. `.github/scripts/test_ui_shell_apps.py` fails when a switcher app's Worker
  does not bind or write the rows, or when Home allows an icon or accent the switcher cannot draw.
- **邮件 suite** (`src/suite.ts`, `mailSuite(app, pathname, location)`): 邮件 › 收件, 邮件 › 摘要 and 邮件 › 分拣 share
  one tab row, 收件箱 · 摘要 · 日报 · 分拣 · 投递 · 运行, and under a tab with several pages one row of its pages (运行
  holds each app's health and settings). Data only: each app draws the links its own way, a page on the same app as a
  router path and one on another app as its full address in the page's zone. A tab whose pages span the suite opens
  its first page on the app drawing it (运行 on 邮件 › 分拣 opens 分拣设置). Each app's tests check that it serves every
  page the suite opens on it.
- **Styles** (`shell.css`): `.pc-chip` (an app's icon on its hue, the only place a hue appears), the switcher,
  `.pc-appbar` / `.pc-tabs` for apps that adopt the shared bar (at most six tabs; actions are buttons, not tabs), and
  `.pc-subtabs` / `.pc-subtab` for a tab's pages under the bar (the current one a filled pill).

Run `bazel test //packages/ui-shell:check` for acceptance and `bazel build //packages/ui-shell` for the package.
