# 查找 and the Watch pages on one screen

Branch: claude/project-thread-cn8joy
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner's notes on the released 阅读 pages: long lists and stacks of cards go, a time is chosen over a chart, and 查找 may
look better. 浏览记录 stays as it is.

## Done

- 查找: one card holds the box and its conditions. Each result has the site's badge and says when, how long and how often
  the page was read. Two charts beside them, when and on which sites, cover everything found and narrow it by a click.
  `SearchPagesResponse.summary` carries their numbers with the first page, added up from the rows the search already holds.
- Watch 变化: `/` is one screen of charts. The cards under it are gone; `/?range=7d` lists every change by the time it was
  found, one line each, with the time chosen over the shared history chart. `ListChanges` takes `start_time`, `end_time` and
  `state != SUPPRESSED`; the time is a bound on the change IDs, so there is no new index.
- Opening a change marks it read. The 已读 button stays on a watch's own page.
- Watch 运行: a line of facts, the checks a day, the browser ledger, which page could not be read on which day, and how often
  pages are checked. The groups of cards are gone; a page's window says what is wrong with it.

## Evidence

- `//watch:check`, `//recall:check`, `//proto:check`, `//personal-mcp:check`, `//tools/css:check`,
  `//tools/web-controls:check`; both `ui_check` runs hold the new pages. Synthetic data only.
- Pictures of every changed page at 1440 and 390 px were looked at.

## After release

- The redesign thread looks at the live pages. Older clients see no difference: the new fields are optional.
