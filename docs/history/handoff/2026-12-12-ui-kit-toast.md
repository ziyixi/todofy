# Component library: the plain apps' toast

Branch: claude/project-thread-wdu6nt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- `@ziyixi/ui-dom` draws the kit's toast (`packages/ui-dom/src/toast.ts`): `toastRegion()` is the page's `#toast`, a
  `.pc-toast-region` live region, and `toast(message, { action?, tone? })` shows one frosted `.pc-toast` there with
  an icon by its tone (ok, info for a hint, danger for a failure), the message and at most one `kitLink` action.
  The timings (`TOAST_MS` 5 s, `TOAST_ACTION_MS` 7 s with an action) moved into `@ziyixi/ui-kit/plain`, shared by the
  React kit's `useKit().toast`. `components.toml` lists `toast` and `toastRegion` for the toast.
- Watch, Recall and Mailsort place `toastRegion()` and mark their failures `danger` and their hints (what to fill in
  first, already listed) `info`; Links dropped its own toast for the shared one.
- The apps' `.toast` rules went, with the plain `button` rules left only for it: Links' and Mailsort's page-wide
  `button` look, Watch's and Mailsort's `button.link`. Watch and Recall keep their `button` rule for their own
  controls (a page's blocks; an hour, a session's row, a filter chip, a capture).
- Checked: the kit's, the four apps' and the site's tests and UI checks, `//tools/css:check` and
  `//tools/web-controls/...`; screenshots of each app's toast (a hint, a failure, 已删除 with 撤销) at 1440 and 390
  dark, and every page of the four apps.

## Earlier

- The kit and its site (`docs/history/handoff/2026-12-12-ui-kit.md`), rule UI-KIT and Fleet, Todofy, Model Router,
  Home and Mail Hero on the kit (`docs/history/handoff/2026-12-12-ui-kit-rule.md`), planning-ui on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-planning.md`), Tasks web on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-tasks-web.md`), the plain-DOM builders with Links, Watch, Recall and
  Mailsort on them (`docs/history/handoff/2026-12-12-ui-kit-dom.md`), Storage's console on the kit with rule UI-KIT's
  ledger empty (`docs/history/handoff/2026-12-12-ui-kit-storage.md`), the plain apps' cards, numbers, meters,
  segmented controls and empty states on the kit (`docs/history/handoff/2026-12-12-ui-kit-display.md`), their text
  boxes and form rows on the kit (`docs/history/handoff/2026-12-12-ui-kit-fields.md`), their buttons on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-buttons.md`), the site's Access application recorded
  (`docs/history/handoff/2026-12-12-ui-kit-access.md`).
