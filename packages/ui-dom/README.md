# @ziyixi/ui-dom

The plain-DOM helpers and components the framework-free web UIs (Books, Links, Mailsort, Piano, Recall, Storage,
Watch) and `@ziyixi/ui-charts` share, so a fix to the toast or a meter lands once. No framework, text only ever as
text (never HTML).

- `el`, `fill`, `button`: elements from a tag, attributes and children (strings become text nodes; null and false are
  skipped). `button` is a bare one, for a control of the app's own (an hour cell, a session's row).
- `kitButton(label, onClick, { kind?, size? })`, `kitIconButton(icon, name, onClick, { size? })` and
  `kitLink(label, onClick)`: the kit's button (secondary, primary, tint, quiet, danger, danger-quiet; `size: 's'`),
  its square icon button named for a screen reader (a `kitIcon` or a glyph), and its text button. Any other attribute
  (a class of the app's own to find it by, aria-pressed) is kept.
- `toastRegion()` and `toast(message, { action?, tone? })`: the kit's toast. The app places the region (`#toast`, a
  polite live region) once at the end of its page; `toast` shows one frosted toast there with an icon by its tone
  (ok, the default; `info` for a hint such as what to fill in first; `danger` for a failure), the message and at most
  one action drawn as the kit's text button (撤销, 重试). It goes after `TOAST_MS`, or `TOAST_ACTION_MS` with an
  action, the React kit's timings.
- `typing(event)`: whether a key was typed into a field or a kit panel (neither is ever a shortcut).
- `onShownAgain(read, now?)`: reads a page left open again when it is shown after `OLD_AFTER_MS` or on a new local day,
  so that an app kept on a phone never shows yesterday as today. It answers the function that ends it. It does not look
  at what the page holds: leave it out where the owner types.
- `card`, `kpi`, `meter`, `segmented`, `emptyState`: the kit's card (stacking its parts), number, thin meter,
  segmented control and empty state, drawn by `@ziyixi/ui-kit/kit.css`.
- The component kit's controls, the markup and keys of `@ziyixi/ui-kit`'s React components (rule UI-KIT keeps the
  browser's own out of the apps), built from the kit's React-free part `@ziyixi/ui-kit/plain`:
  - `textField(control, { label?, hint?, icon?, suffix?, wrong? })`: the app's own input or textarea in the kit's box,
    with the labelled row around it given a label or a hint; `wrong` is what the browser says when it refuses the value
    (the format, in Chinese); `markInvalid(control, invalid)` marks the box for an error.
  - `selectField({ label, options, value, onChange, name? })`: a select; with `name`, a hidden input inside the
    trigger carries the value, so `FormData` and `form.elements` read it.
  - `checkbox({ checked, onChange, text })`: the kit's box over a real input.
  - `dateField({ label, value, onChange, name?, min?, max?, clearable? })` and
    `timeField({ label, value, onChange, name? })`: a day from the kit's calendar panel (YYYY-MM-DD), a time as HH and
    MM boxes, where 1430 is typed straight over a set time and one digit counts only once Enter or leaving the field
    ends it. `openDatePanel(anchor, options)`
    opens the same panel from a button of the app's own (Recall's day title).
  - `confirmDialog({ title, body?, confirmLabel?, cancelLabel?, danger? })`: the kit's question on a modal `<dialog>`,
    a promise of the answer; `confirmMessage(message, options)` takes one sentence and splits it at its first ？ into
    the title and the body. An app's `Host.confirm` is one of them, so tests answer it themselves.
  - `openPopover(anchor, content, { onClose })` and `kitIcon(name)`: the glass panel and the icons the others use.

  The kit's own words are Chinese; `language: 'en'` switches a control to English. An app that uses them imports
  `@ziyixi/ui-kit/kit.css` after the shell's stylesheet. A panel lives in `<body>` (in the open dialog, when its anchor
  sits in one), outside the app's own popovers: an app that closes its popover on an outside click checks
  `event.composedPath()` for `.pc-pop` (the panel may be gone by the time the click reaches the document).

Components only one app uses (Mailsort's chip, Recall's menu, keys hint and site picker) stay in that app's
`components.ts`.

## Use

Add `"@ziyixi/ui-dom": "workspace:*"` and `"@ziyixi/ui-kit": "workspace:*"` to the app's `web/package.json`; the build
reads them from there. ui-kit is needed too: its kit.css is the look, and Vitest resolves ui-dom's import of
`@ziyixi/ui-kit/plain` from the app's own `node_modules`.

Tests choose in the kit's controls as the owner does, with `@ziyixi/ui-dom/testing` (never in production code):
`kitTrigger(scope, label)`, `shownValue`, `openOptions`, `chooseOption(scope, label, option)`, `chooseDay(scope,
label, 'YYYY-MM-DD')` and `pickDay`.

`bazel test //packages/ui-dom:check` runs its type check and tests.
