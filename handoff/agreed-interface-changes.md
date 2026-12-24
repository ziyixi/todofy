# Interface changes the owner agreed to

Branch: claude/project-thread-6e3a5p
Status: in-progress
Updated: 2026-12-24
Area: todofy, watch, recall, newsletter-console, tasks, dashboard

Stopped on 2026-12-24 07:20Z at the plan's limit. All fourteen changes are written, with tests; the apps' own checks passed for
each app alone, not yet for this branch as a whole.

## Left

1. A second reader: Todofy and Recall were half read (the last Recall commit holds that reader's unfinished repairs of deleting a
   site's record: run its tests first); the Newsletter console, Home, Tasks and Watch were not read.
2. Home: finish the smaller entries of its list (`home-pages` in the project's `merge-review/wip-2026-12-24/wave1b.js`), and look at
   its pages at 1440 and 390 pixels.
3. Watch's change was built on todofy#1252 and applies without it; run its checks again once that is on `main`.
4. Tasks: only the workflow `tasks-mac.yml` can prove the Swift lines.
5. One pull request for all, this note into `docs/history/handoff/`, then a look at the live pages on a phone's width.
