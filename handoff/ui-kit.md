# One component library for every UI, and its site

Branch: claude/project-thread-wdu6nt
Status: in-progress
Updated: 2026-12-12

## Done

- `packages/ui-kit` (`@ziyixi/ui-kit`): `src/kit.css` (every component as `.pc-*` classes, tokens only) and React
  components on it: Button, IconButton, LinkButton, Segmented, Tabs, Pager, Checkbox, Switch, TextField, TextArea,
  Select (drawn list, no native pop-up), Popover, Menu, MenuButton, useContextMenu, Dialog, KitProvider/useKit (toasts
  with 撤销, confirm), Tag, Card, Stat, ProgressBar, Loading, EmptyState; `.pc-table` and `.pc-md` are CSS only.
  Visual numbers are the Mac kit's (tasks/mac `Views/Kit`, the approved round-3 design): controls 30/26 px, fields 32,
  menu rows 30, tags 22, frosted-glass floating layers. Placeholders use `--pc-subtle` (4.5:1); Button takes a ref.
- `components.toml`: each component's class, React exports, `@ziyixi/ui-dom` builder and Mac counterpart;
  `test/registry.test.ts` keeps it, kit.css and index.ts in step and checks kit.css uses only declared tokens.
- `packages/ui-tokens`: kit tokens added (control heights with a touch-screen size, glass, pop/raised/lift shadows,
  focus ring, accent-soft, separator, scrim, knob, `--pc-text-2xs`, `--pc-radius-xs`/`-pop`). Additive only.
- The library's site, a new owner app `ui` (`tools/new_app.py`, host `ui.<zone>`, Home tile 组件库, switcher icon
  `layout-grid`): `ui/web` is a Primer-style catalogue (overview, nine foundation pages, one page per component with
  live examples, React and HTML code, props, when to use / not, keyboard and screen reader, the Mac name); the Worker
  serves the built site from static assets behind Access with the strict CSP. `ui_check.json` covers all 33 pages.
- Release jobs pass only the secrets their unit reads: `ci_jobs.release_secrets` (the deploy token, each input of the
  unit's release action, Home's private-source key); `worker-release.yml` declares them (region `release-secrets`), the
  generated jobs, the two hand-kept ones and the Private lane's Home redeploy name them, and every permission says what
  it is for. zizmor: ci.yml secrets-inherit 15 → 1 (the recipe check matrix), undocumented-permissions 26 → 12.
- `tools/worker-test/owner-surface.mts`: the ops-status tests' shared Access readiness and host checks (Newsletter
  console, `ui`, the app template), so a new app's tests are not a copy of another app's.
- `web_package` gives each UI bundle its tsconfig and the shared base (Vite read them from wherever another action had
  left them: a race that failed Mailsort's bundle). Tasks' phone quick-add test dates "today" in the app's time zone.

## Next

1. After merge, its Access application: an `[[access]]` rule in `ui/app.toml` (kind owner, paths [""]), then
   infra/README.md "Adding an app": Infra apply with the `expect` the reconcile prints, the recorded id and
   `ACCESS_AUDIENCE`; open the page through Access and check Home's tile turns healthy.
2. Rule UI-KIT: a per-app ledger of native controls (`<select>`, date/check inputs, `window.confirm`) and hand-drawn
   kit components in app CSS, only falling; Mac names in components.toml checked against tasks/mac sources.
3. Move the apps onto the kit one by one (React apps on `@ziyixi/ui-kit`, plain-TS apps through `@ziyixi/ui-dom`).
4. After the Mac redesign's four steps land, move the generic Mac controls into a shared Swift package.

## Evidence

- Local Bazel: `//packages/ui-kit:check`, `//ui/web:check`, `//ui/worker:check`, `//ui/deploy:check`,
  `//ui/web:ui_check` (33 pages × 1440 / 390 / 390 night), `//tools/css:check`, `//.github/scripts:audit_test`,
  `//tools/service-catalog/...`, `//tools/new-app:all`, `//newsletter-console/worker/...`, all twelve web bundles,
  `//tasks/web/test:browser_phone_layout_test` pass.
