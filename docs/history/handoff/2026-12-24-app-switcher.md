# The app switcher in two parts

Branch: claude/project-thread-hysdiy
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

The list at the top left had grown to 13 rows of equal weight: the bookshelf and the piano stood beside mail and money,
while the owner's public site was missing and the component site could only be opened from Home.

## Changes

- The switcher is one list in two parts. A row with its mark is a suite or an app opened every day; under a line, 更多 is
  plain words side by side for what is opened now and then. Nothing needs a second click.
- `[platform.switcher] more = true` in an app's `app.toml` puts it under 更多: `api`, `flows`, `links`, `memory`, `piano`,
  `ui` and `website`. A new app starts there (`tools/new-app/template/app.toml.tmpl`).
- A `site` may have a switcher place. Its row opens in a new tab, because nothing on a public page leads back.
- 书架 is a page of the 阅读 suite, after 每日简报. The shelf has the suite's bar; the reader's own bar is unchanged.
- A private app is always a row; its catalogue refuses `more`.
- What it is: [ui-shell](../../../packages/ui-shell/README.md), [service catalog](../../service-catalog.md).

## Evidence

- `//packages/ui-shell:check`, `//books/web:check`, `//tools/css:check`, `//tools/service-catalog:all` and
  `.github/scripts/test_ui_shell_apps.py`.
- The open list on the built pages of five apps with two made-up private rows at 1440, 834 and 390 px: 361 px high with a
  mouse and 397 px by touch, no scrolling, no sideways overflow.

## After release

Every owner page takes the new list with its own release. A page kept on a device shows the old one until its next load.

The look at the released pages found one fault, in Tasks on a phone: More opens the side column as a sheet that starts
lower than the wide layout's column, and the list, placed against the window, covered its own button. It now hangs under
the button there, and `phone-layout.spec.ts` measures it.
