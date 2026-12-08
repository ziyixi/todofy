# One tab row for the 邮件 suite

Branch: claude/project-thread-6286of
Status: merged
Archived: 2026-12-08

## Done

- `@ziyixi/ui-shell` gained `MAIL_SUITE` and `mailSuite()` (`src/suite.ts`, data only) and the `.pc-subtabs` row.
  `appUrl` takes an optional path, for a page other than an app's owner page.
- 邮件 › 收件, 邮件 › 摘要 and 邮件 › 分拣 draw the same six tabs, 收件箱 · 摘要 · 日报 · 分拣 · 投递 · 运行, in place of
  their own 5 + 6 + 3. Under a tab with several pages a second row lists them: 摘要 (关注, 事件), 分拣 (概览, 分级),
  投递 (概览, 记录, Webhook 目标) and 运行 (摘要健康, 模型预算, 摘要设置, 收件设置, 分拣设置). A page on the same
  app moves through its router; another app's page opens at its address. 运行 opens the current app's own run page.
- 邮件 › 摘要's phone bottom bar is gone: on a phone the suite row scrolls under the app bar, as in the other two.
  Its 更多 page still answers at `/more` (under 运行). The attention count sits on 摘要 and 关注, the failed-delivery
  count on 投递.
- Each app's tests check the rows, the current marks, and that it serves every page the suite opens on it.
- Moving between the three apps crosses Cloudflare Access applications; within one Access session it is seamless,
  after the session expires the first switch may show the login page.

## Checks

- `//packages/ui-shell/...`, `//mail-hero/web/...`, `//todofy/web/...` and `//mailsort/web/...` pass locally, the
  apps' JS budgets included.
- 邮件 › 摘要 and 邮件 › 分拣 checked in Chromium at 1440 and 390 px.
