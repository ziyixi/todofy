# Recall opens on charts of when the owner read

Branch: claude/project-thread-cn8joy
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner approved the redesign of the owner UIs on 2026-12-22. This branch is Recall's part of it (浏览记录, 查找 and
设置), after Watch's (`2026-12-22-watch-overview.md`): its pages, not the suite's bar or the charts.

## Done

- `GetActivity` (`proto/recall/ui/v1/activity.proto`): seconds of focus by the hour for all devices, each device and the
  sites read longest, and the latest visits, computed from the visits of at most 15 days (`recall/docs/design.md` §8).
  Nothing new is stored.
- `/` starts with the facts and the search box, the hours of this week beside the sites read longest, two weeks of days
  by device and the latest pages. Today's timeline follows; `/day/<date>` is a day alone, as before.
- A click opens one window, its chart first: an hour's pages on a time line, a day's hours, a site's two weeks.
  `/?site=<host>` opens a site's window.
- 查找 shows the sites read longest beside the results; 设置 uses the width of a desktop.
- Bugs of these pages found by a review: a page deleted from its detail stayed in the list it was opened from, after a
  refused change of the settings the next edit of the site lists dropped sites added elsewhere, operators typed in the
  search box were searched as words after a tap on a chip, and a double tap on 更多 loaded the same page twice.

## After release

Nothing to do by hand: the charts read what is already recorded.
