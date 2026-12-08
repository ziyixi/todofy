# One name per app, and Home's cards open the apps

Branch: claude/project-thread-6286of
Status: merged
Archived: 2026-12-08

## Done

- Seven app.toml entries take the name the shared app switcher, the app's own bar and its tab title already use:
  服务器, 模型路由, 每日简报, 邮件 › 收件, 邮件 › 摘要, 邮件 › 分拣 and 任务. Only the entries' `name` changed; the
  Access application names, hosts and ids are the same, so `infra/access.tf` did not change. Home's generated
  registry was regenerated (`tools/service-catalog/catalog.py`).
- `.github/scripts/test_ui_shell_apps.py` now also requires each switcher line's name to equal its app.toml entry's.
- Home's app cards (首页 and 应用) open the app itself when its entry has an address; a 详情 link in the card's
  corner opens the app's page in Home. Background services without an address still open their page from the card.
- Home's navigation hints name the apps by these names (在模型路由查看, 打开每日简报, 打开服务器, 打开邮件 › 收件).
  Signal labels about the Newsletter engine, the flow and stage names (每日 Newsletter, Todofy 摘要) and the Tasks
  app's own English title are unchanged.
- The catalog's frozen-metadata test lists the renames with their date.

## Checks

- `//dashboard/...`, `//tools/service-catalog/...`, `//packages/ui-shell/...` and the switcher check pass locally.
- 应用 checked with synthetic data at 1440 and 390 px.
