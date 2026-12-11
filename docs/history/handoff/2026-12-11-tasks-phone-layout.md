# Tasks: phone layout for the home-screen app

Branch: claude/project-thread-sjjz21
Status: merged
Archived: 2026-12-11

## Done

- Owner 2026-12-11: install Tasks on an iPhone as a home-screen web app (no developer account, so no native app) and
  give it a phone layout in the spirit of phone task apps, keeping Tasks' own look, features, no title parsing and no
  keyboard shortcuts.
- At phone widths (`phone.ts` `PHONE_QUERY`, ≤760 px; `phone.css`, imported last): a bottom tab bar (Inbox, Today,
  Upcoming, Focus, More), More raising the sidebar as a sheet above it, a round add button on list pages, the page
  inside the safe area (`viewport-fit=cover`, `env(safe-area-inset-*)`), 16 px fields so iOS does not zoom, larger
  rows and completion targets, the row "…" hidden on touch-only phones (long press and swipes remain).
- `QuickAddSheet`: name, description and chips (date, priority, labels, project) in a sheet held above the keyboard
  (`useKeyboardInset`, `--keyboard-inset`); Add keeps the sheet open for the next task; More options continues in the
  details dialog with the draft. Wider windows keep the details dialog for adding.
- `Dialog`: at phone widths every dialog is a bottom sheet with a grabber; a pull on its header past 110 px closes it.
- `usePullToRefresh`: a pull at the top of the page (capture-phase touch events; the root's bounce is off) reads the
  list and the catalog again, and bumps Plan, Focus, GTD, Goals and Mail's refresh revisions.
- The old narrow drawer and its menu button are gone; `sidebar-resize.spec.ts` checks the More sheet instead.
- Fleet's `td.details span + span` moved above the span rules with more specificity, so the CSS check's
  descending-specificity count for Fleet is back at its baseline.
- Feature markers for the web/Mac parity manifest: `phone.tab-bar`, `phone.quick-add-sheet`, `phone.details-sheet`,
  `phone.pull-refresh`, `phone.safe-area` (all web-only).

## Evidence

- Local: web tsc, `//tasks/web:lint`, all web unit tests (new `phone.test.ts`), `//tools/css:check`, and Playwright
  `phone-layout.spec.ts` (new, 5 tests) plus the phone-width specs (touch, sidebar resize, task details layout, mail,
  goals page, focus time, title bar, PWA launch) against the synthetic local D1.
- Screenshots at 393×760 (iPhone 15 emulation) checked by hand; Chrome cannot emulate the notch's safe-area insets.

## After merge

- Web Push reminders follow in the next change on the same branch.
