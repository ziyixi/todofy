# @ziyixi/ui-dom

The plain-DOM helpers and components the framework-free web UIs (Mailsort, Recall, Watch) share, so a fix to the
toast or a meter lands once. No framework, no dependencies, text only ever as text (never HTML).

- `el`, `fill`, `button`: elements from a tag, attributes and children (strings become text nodes; null and false are
  skipped).
- `toast(message, action?)`: the page's `#toast` with an optional action (撤销), hidden after `TOAST_MS`.
- `typing(event)`: whether a key was typed into a field (typing is never a shortcut).
- `card`, `kpi`, `meter`, `segmented`, `emptyState`: the components each app's `styles.css` draws.

Components only one app uses (Mailsort's chip and label picker, Recall's menu, keys hint and site picker) stay in that
app's `components.ts`.

## Use

Add `"@ziyixi/ui-dom": "workspace:*"` to the app's `web/package.json`, `npm = ["@ziyixi/ui-dom"]` to its
`web_package`, and `//<app>/web:node_modules/@ziyixi/ui-dom` to the deps of each source library that imports it.

`bazel test //packages/ui-dom:check` runs its type check and tests.
