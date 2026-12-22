# One bar for each suite of owner apps

Branch: claude/project-thread-5maa8v
Status: merged
Archived: 2026-12-22

The third part of the owner UI redesign approved on 2026-12-22. The app switcher listed fifteen apps; it now has one row
for each suite and each app of its own, and the apps of a suite share one row of tabs.

## Done

- `packages/ui-shell`: `SUITES` (邮件, 阅读, 个人控制台), the bar in its three forms (`SuiteBar`, `mountSuiteBar`,
  `suiteBarHtml`) and the switcher's rows by suite ([README](../../../packages/ui-shell/README.md)).
- Home, Fleet, Model Router, Storage, Newsletter console, Watch, Recall, Mail Hero, Todofy and Mailsort draw that bar in
  place of their own; Home's `TabBar` is gone. Links, the component site and Tasks keep the switcher alone.
- No address moved: each app serves the pages it did, at the paths it did.
- On a phone the tabs are a bar at the bottom. The counts on tabs are gone: what waits for the owner is in Tasks.

The pages under the bar are redrawn app by app in their own pull requests.
