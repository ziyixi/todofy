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
  as HTML inside a `<details>` element, for a page a Worker writes without a framework (Storage). It opens and
  closes without a script; the page's script adds Escape and an outside press. Links are built from the request's
  host. A test keeps its names, links and order equal to `mountAppSwitcher`'s.
- **App list** (`src/apps.ts`): one name per app (the name its bar, tab title and Home use), its group, icon and hue
  (equal to its app.toml entry `icon` and `accent`) and its subdomain and owner path. A page builds the link from
  its own zone (`appUrl(app, location)`, or the request URL on a server), so no absolute URL enters a bundle and the apps' same-origin dist checks still hold.
  `.github/scripts/test_ui_shell_apps.py` checks every line against app.toml and the Worker's Custom Domains, and
  that every Home app tile has a line. A private app passes itself as `extra` instead of being named here.
- **Styles** (`shell.css`): `.pc-chip` (an app's icon on its hue, the only place a hue appears), the switcher, and
  `.pc-appbar` / `.pc-tabs` for apps that adopt the shared bar (at most six tabs; actions are buttons, not tabs).

Run `bazel test //packages/ui-shell:check` for acceptance and `bazel build //packages/ui-shell` for the package.
