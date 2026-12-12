# UI tokens

The shared design tokens of every Personal Cloud owner UI ("暖纸墨蓝": warm paper ground, off-white cards, ink text,
one ink-blue accent). Apps compile them in; nothing is loaded across hosts at runtime.

```ts
import '@ziyixi/ui-tokens/tokens.css' // first, before the app's own stylesheets
import { SERIES, HUES, contrast, parseTokens, resolveToken } from '@ziyixi/ui-tokens'
```

`src/tokens.css` declares `--pc-*` custom properties on `:root` in three layers:

- **Primitive palette** (`--pc-paper-*`, `--pc-ink-*`, `--pc-blue-*`, `--pc-green-*`, `--pc-amber-*`, `--pc-red-*`,
  `--pc-slate-*`): used only inside this file.
- **Semantic tokens**, the only ones apps use: grounds and text (`--pc-bg`, `--pc-surface`, `--pc-surface-2`, `--pc-fg`,
  `--pc-fg-2`, `--pc-muted`, `--pc-border`, `--pc-line`, ...), the one accent (`--pc-accent`, `--pc-accent-bg`,
  `--pc-accent-fg`, `--pc-on-accent`, `--pc-focus`), status per tone `ok`/`warn`/`danger`/`info` (word colour
  `--pc-<tone>`, `-mark` for the shape beside the word, `-bar`, `-bg`, `-border`), identity hues for app icon chips
  (`--pc-hue-<name>-bg/-fg`, the app.toml entry `accent`), chart series `--pc-series-1..8` and the market pair
  `--pc-gain`/`--pc-loss`, type (`--pc-font-sans`, `--pc-font-mono`, `--pc-font-read`, `--pc-text-xs..num`), space
  (`--pc-space-1..7`, 4 to 48 px), shape and size (`--pc-radius-s/m/l` 6/8/12 px, `--pc-control-h`, `--pc-touch`,
  `--pc-content-narrow` 768 px, `--pc-content` 1232 px), `--pc-shadow-overlay` (overlays only), `--pc-backdrop` and
  `--pc-motion-fast`/`--pc-motion` (0 under reduced motion). Two app-specific colour groups keep older palettes out of
  app stylesheets: `--pc-light-content` (a white ground in both schemes, for content drawn for a white page) and
  `--pc-recall-options-*` (the recall extension's options page).
- **Component kit** (used by [`@ziyixi/ui-kit`](../ui-kit/README.md) and, generated, by the Mac app): control
  heights `--pc-button-h`/`-s` (30/26 px), `--pc-field-h` (32), `--pc-row-h` (menu rows, 30), `--pc-tag-h` (22), larger
  on a touch screen (`pointer: coarse`); `--pc-radius-xs` and `--pc-radius-pop` (13, floating layers); frosted glass
  (`--pc-glass`, `--pc-glass-edge`, `--pc-glass-blur`, `--pc-shadow-pop`), `--pc-shadow-raised` (a segmented pill),
  `--pc-shadow-lift` (a dragged card), the focus ring `--pc-ring`, `--pc-accent-soft` (a menu row under the pointer),
  `--pc-separator`, `--pc-scrim` and `--pc-knob`. Shadows stay for things that float or are lifted.
- **Density**: `data-density="compact"` on any element shrinks body text to 14 px and controls to 32 px for dense
  pages; it changes no colour.

- **Night scheme**: a page that sets `data-color-scheme="auto"` on `<html>` follows the system's dark setting; the
  semantic tokens (grounds, text, accent, status, hues, series, gain/loss, shadow) then take night values with the same
  contrast rules. Pages without the attribute stay light. Apps that already had a dark mode opt in as they migrate;
  the rest follow once every app is on these tokens.

Rules: one accent, meaning "clickable / primary action"; status is a shape plus a word and colour only reinforces it;
borders instead of shadows; no external fonts or URLs.

While an app migrates, it keeps its own variable names and points them at the shared ones
(`--accent: var(--pc-accent)`), as Home's `web/src/styles/tokens.css` does; its token test resolves those references
with `parseTokens` and `resolveToken` and measures them with `contrast`.

`index.ts` also exports `SERIES`, `MARKET` and `HUES` for SVG and canvas drawing; `test/tokens.test.ts` keeps them
equal to the stylesheet and measures every word colour at 4.5:1 and every mark at 3:1 on the grounds they sit on.

Run `bazel test //packages/ui-tokens:check` for acceptance and `bazel build //packages/ui-tokens` for the package.
Package scripts delegate to Bazel; a frozen pnpm workspace install links the source exports for development.
