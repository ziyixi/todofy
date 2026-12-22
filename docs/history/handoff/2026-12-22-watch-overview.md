# Watch opens on a chart of its 28 days

Branch: claude/project-thread-cn8joy
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner approved the redesign of the owner UIs on 2026-12-22. This branch is Watch's part of it: its pages, not the
suite's bar (`packages/ui-shell`) or the charts (`packages/ui-charts`), and not the way a watch is added (`/new` is
unchanged; a design for picking a block on the page itself is made elsewhere).

## Done

- `GetActivity` (`proto/watch/ui/v1/activity.proto`): per watch and hour what was checked, what could not be read, what
  changed and what the filters dropped, and how long each way of reading took. Two small tables (`check_hours`,
  `watch_hours`, store schema 8) count it from this release on; the changes of the days before are still there, the
  failures are not, so the page says from when it counts them.
- `/` starts with the facts, the steps from page to notice and every page's 28 days on one chart, beside how often
  pages are checked and how long reading takes. The changes to read follow, as before.
- A click opens one window, its chart first: a page's 28 days and a day's changes with their diffs, a day over all
  pages, what could not be read, one way of reading. `/?watch=<id>` opens a page's window.
- `/watches` shows each page's 28 days in its card, `/status` starts with today's checks and the checks of each day.
- Bugs of these pages found by a review: the settings showed 6 hours for a browser watch on its default of 24, what was
  typed there was lost when another button was used, a second save repeated the first one's request ID, an action
  refused because the watch had changed elsewhere left the old page, 撤销 did not read the list again, and the change
  lists ended at their first page.

## After release

The counts start empty: the lines of what could not be read fill from the first day on. Nothing to do by hand.
