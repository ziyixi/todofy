# One component library for every UI

Branch: claude/project-thread-wdu6nt
Status: in-progress
Updated: 2026-12-11

## Done

- `packages/ui-kit` (`@ziyixi/ui-kit`): `src/kit.css` (every component as `.pc-*` classes, tokens only) and React
  components on it: Button, IconButton, LinkButton, Segmented, Tabs, Pager, Checkbox, Switch, TextField, TextArea,
  Select (drawn list, no native pop-up), Popover, Menu, MenuButton, useContextMenu, Dialog, KitProvider/useKit (toasts
  with 撤销, confirm), Tag, Card, Stat, ProgressBar, Loading, EmptyState; `.pc-table` and `.pc-md` are CSS only.
  Visual numbers are the Mac kit's (tasks/mac `Views/Kit`, the approved round-3 design): controls 30/26 px, fields 32,
  menu rows 30, tags 22, frosted-glass floating layers.
- `components.toml`: each component's class, React exports, `@ziyixi/ui-dom` builder and Mac counterpart;
  `test/registry.test.ts` keeps it, kit.css and index.ts in step and checks kit.css uses only declared tokens.
- `packages/ui-tokens`: kit tokens added (control heights with a touch-screen size, glass, pop/raised/lift shadows,
  focus ring, accent-soft, separator, scrim, knob, `--pc-text-2xs`, `--pc-radius-xs`/`-pop`). Additive only; the Mac
  generator picks the hex and length ones up as new names.

## Next (this branch or the next)

1. The component library site: a new owner app (`tools/new_app.py`) serving a Primer-style catalogue built from
   `components.toml`: foundations (colour, type, space, shape, glass, motion, night, density), one page per component
   with live examples, light/night and the Mac counterpart. Its Access application follows through Infra apply.
2. Rule UI-KIT: a per-app ledger of native controls (`<select>`, date/check inputs, `window.confirm`) and hand-drawn
   kit components in app CSS, only falling; Mac names in components.toml checked against tasks/mac sources.
3. Move the apps onto the kit one by one (React apps on `@ziyixi/ui-kit`, plain-TS apps through `@ziyixi/ui-dom`).
4. After the Mac redesign's four steps land, move the generic Mac controls into a shared Swift package.

## Evidence

- `bazel test //packages/ui-kit:check //packages/ui-tokens:check`: type check, lint and 5 test files pass locally.
