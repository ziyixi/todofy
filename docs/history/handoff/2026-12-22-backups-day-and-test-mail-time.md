# The backups page shows the last day, the test mail its own time

Branch: claude/project-thread-5maa8v
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- 存储 › 备份: the chart reaches back one day, or up to fourteen when a backup is older. Three days left two thirds of it
  empty on a normal day. The first line only counts the apps that report no backup; their names stand under the page.
- 流程: the test mail's time ends when the mail was handled. It used to end when Home's half-hourly check saw it, so every
  day read 30 minutes.

## Checks

- `//dashboard/web/...` with a test for each; both pages drawn with synthetic data at 1440 × 900.

## After the release

- Look at both pages on the live console.
