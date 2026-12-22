# The console's new first screens

Branch: claude/project-thread-5maa8v
Status: merged
Archived: 2026-12-22

The third step of the redesign (shared charts and suite bars came first): Home's 总览, 用量 and 发布 each show one screen
of charts, and 事项 keeps what needs a decision.

## Done

- `GetSystemOverview` and `GetReleaseHistory` on Home's owner API: the last two weeks of every entry, the system map with
  its amounts, and the releases by commit from `history.json` of the `deploy-state` branch. No new outbound call in a tick;
  an open 发布 reads one file more, so `RELEASES_CALLS_PER_VIEW` is six.
- 总览 (`#/`): the map, fourteen days of every app, the month's model cost, allowances, releases and backups. Every mark
  opens one window with its detail.
- 用量 (`#/usage`) and 发布 (`#/releases`): facts and charts first, the tables under them one at a time.
- 事项 (`#/items`) took the agent's status, the changes in effect, the switches and the activity from the old first page.
- The attention strip stays on 事项, 应用, 流程 and 备份 only.
- The canary's record keeps each day's last run, so several manual runs on one day no longer push out earlier days; the R2
  operations are labelled as the month's.
- Every earlier address still opens its page (`router.test.ts`).

## Checked

- Worker unit and runtime tests, the page tests, and `ui_check` at 1440, 390 and 390 dark on synthetic answers.

## After the release

- The map's amounts start on the day of the release: the 24-hour view is an estimate until a whole day is traced, and says
  from which day each stop is counted.
- The map shows the public apps. A private app's stops come with the private registration (`map` in its catalogue).
- 定时任务 and 约定 join 总览's second row from another branch.
