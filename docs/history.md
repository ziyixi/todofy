# History and dated compatibility

This page records earlier layouts and the evidence that must survive cleanup. It is not a declaration of
current production state; [HANDOFF](../HANDOFF.md) says where the current work is.

## Old handoff notes

Until 2026-12-24 every branch wrote a note, archived under `docs/history/handoff/`; before 2026-12-03 there was one a
day. The [pull requests](https://github.com/ziyixi/todofy/pulls?q=is%3Apr+is%3Amerged) say the same, so the notes were
deleted. Git keeps them: `git log --diff-filter=D --name-only -- docs/history` names each file and the commit that
removed it. The Codex gateway's 6.1 runtime [monitor](history/codex-monitor.md) stays here.

## Brief retirement, decided October 28

By the owner's decision of 2026-10-28, the release that merged `claude/retire-brief` removed Brief completely, with no
data migration: the app, its owner API `brief.ui.v1` (`proto/retired.json`), its CI jobs, Home's tile and Ops
binding, its Model Router caller entry and the catalog, tool and infrastructure entries. Its source collection lives
on in Newsletter's researcher, and Newsletter stays the daily briefing. Its Access applications and feedback policy
were deleted through `infra/retired.tf` on 2026-10-29, and its Worker script with the Durable Object and the GitHub
`BRIEF_*` settings by hand in the same teardown. The last commit with Brief's source is `c928f889`; see
[Brief (retired)](history/brief.md).

## Todofy's task writes leave, decided October 21

By the owner's decisions of 2026-10-21, Todofy writes no task: it summarises mail, keeps the summaries and the
ledger, and serves the newsletter's reports. Tasks converts a mail itself through Todofy's new private `Mail`
entrypoint (`todofy.mail.v1`, [Mail API](../todofy/docs/mail-api.md)), which replaced `PlusService` and
`MailReadinessService`; Home took over the daily reminder; Tasks keeps GTD and takes the watch app's task proposals.
The morning brief's carryover now lists the mail still awaiting a decision instead of open mail tasks.

The same release removed Todofy's reminder, its GTD ledger (the daily Tasks snapshot, the Sunday review and the
GTD page), its task intents (task-intent-v1) and the task writes of mail summarised before mail stopped creating
tasks, with the switches `TODOFY_REMINDER_ENABLED`, `TODOFY_FORCE_PAUSE_TODOIST` and `TODOFY_GTD_REVIEW_ENABLED`, the
three `TODOFY_TODOIST_*_PROJECT_ID` secrets and the owner API's `ListDailyReminders`, `ListGtdDays` and
`ListGtdReviews` (`proto/retired.json`). Migration `0014_retire_task_writes.sql` refuses to run while a row still
needs those writes, then drops `task_intents`, `task_intent_tasks`, `gtd_snapshots` and `gtd_snapshot_tasks`;
`gtd_daily` and `gtd_reviews` stay until Tasks' one-time import has copied them. For that one release the gateway
still exports `Intents`, `Planning` and `MailApi` as refusals. The design of the GTD ledger
(`todofy/docs/gtd-features.md`) and the removed code are at `b9d18aba`.

The release after it (Boundary B's release 2) made Tasks self-sufficient: Tasks backs itself up into its own
bucket `tasks-backups` from its `TaskJobs` Alarm, and Todofy's job backs up only Todofy's D1, so todofy-core
binds no other app and `TasksApi.exportBackup` is gone. Once the one-time Tasks Todofy import had copied the GTD days,
the weekly reviews, the Mail categories and the routes, its workflow and generator were deleted and Todofy's
`0015_drop_copied_stores.sql` dropped `gtd_daily`, `gtd_reviews`, `plan_categories` and `plan_settings`
(`mail_reminders` stays with the days the one-time host import loaded). The gateway's refusals went, and Mail Hero's
`0011_drop_alert_outbox.sql` dropped the alert outbox its Worker had stopped using in the release before.

## FlowDay retirement and the planning store drop, decided October 20

By the owner's decision of 2026-10-20, the release that merged `claude/retire-flowday` removed FlowDay completely,
with no data migration: the app, its owner API `flowday.ui.v1` (`proto/retired.json`), its CI jobs, Home's tile and
the catalog, tool and infrastructure entries. Its Access applications, their reusable policies and its D1 database
left through `infra/retired.tf`; its Worker script and the GitHub `FLOWDAY_*` secrets were retired by hand. Tasks
keeps Focus. The last commit with FlowDay's source is `777d5f01`; see [FlowDay (retired)](history/flowday.md).

The same release dropped Todofy's planning store. Tasks holds planning since `tasks/migrations/0006_planning.sql`,
and the one-time planning import of 2026-10-20 copied the store into it (its last dry run counted 0 pending).
Todofy's migration `0013_drop_plan_store.sql` drops `plan_task_state`, `plan_tasks`, `plan_edges`, `plan_marks`,
`plan_notes`, `plus_weeks` and `plus_settings`, and every `plan_settings` row but `todoist.mail`: that row and
`plan_categories` keep the Mail categories. Todofy's backup no longer copies the dropped tables, and its
restore tool prints `SKIP <table> (retired)` for them in older backups. The import workflow, its generator and the
planning-identity cutover tool were deleted after the import; they are at `777d5f01`.

## Todoist Plus removal, decided October 18

By the owner's decision of 2026-10-18, the release that merged `claude/tasks-cleanup` removed the Todoist Plus
Chrome extension with no compatibility window, together with its CI job, Todofy's `/plus` page and hooks-host
`/api/plus/*` routes, FlowDay's `FocusEntrypoint` and the nine `PlusService` RPCs only the extension called
(`proto/retired.json`). Tasks hosts Plan, Focus and Mail natively. The last commit with the extension's source is `69ddb339`; see
[Todoist Plus (retired)](history/todoist-plus.md).

## Imported repositories

Mail Hero and Todofy were separate repositories until 2026-09-29; the website joined on 2026-09-30.
Their histories are kept. See [Mail Hero's commit map](../mail-hero/docs/history-map.md) and
[the website's commit map](../website/docs/history-map.md). FlowDay was imported as a snapshot; its original
repository retains its earlier history. Newsletter retains its own runtime and image release after joining here.

## Owner API compatibility

The Cloudflare owner APIs use the shared proto HTTP pattern. The old-client windows (Mail Hero until 2026-11-01,
Home and Todofy until 2026-11-02, Mailsort's `mailsort.ui.v1` until 2026-11-10) closed, and on 2026-12-11 their 410
reload answers, the static `GET /api/csrf` of Mail Hero, Home and Todofy, and Todofy's old `owner_api` core RPC were
removed. On 2026-12-22 the same static reply of
Links, Mailsort, Recall, Tasks and Watch went as well. Those paths now get each app's NOT_FOUND.
These dates do **not** authorise deleting legacy webhook fixtures, schemas, event identities or database migrations.
Frozen bytes prove compatibility with events persisted by older code, including restored backups.

## Historical designs

The September 2026 Todofy migration proposals are superseded. Their full text is available in Git history;
current behavior is described by Todofy's developer notes, gateway contract and setup/recovery guide.

[Home's original design](../dashboard/docs/design.md) still governs storage, tick, guard, canary and digest.
[Its current views](../dashboard/docs/design-v2.md) and `dashboard.ui.v1` replaced the old UI/routes. Keep the
still-current invariants before archiving any section. The [original Ops implementation plan](../contracts/ops-v1/IMPLEMENTATION.md)
labels its superseded handwritten types and its later IDL migration.

Completed rollout proposals may move to a clearly labelled archive after links and current runbooks are updated.
Do not delete operational evidence or scripts needed for import, rollback, recovery or additive schema migration.

## Committed-config rollback

Historical procedure from the 2026-09-30 move to committed Wrangler configs. The variables below were retained
for that cutover's rollback window; this document has not checked whether they still exist. Do not recreate or
use them without checking the current runbook and obtaining the task's required production authorisation.

Before the committed configs, CI generated each config from GitHub variables. These production variables
are still set but **nothing reads them now**; changing one has no effect (change the committed
`wrangler.toml` instead): `CLOUDFLARE_ACCOUNT_ID`, `MAIL_HERO_PUBLIC_HOST`, `MAIL_HERO_D1_DATABASE_ID`,
`MAIL_HERO_D1_DATABASE_NAME`, `MAIL_HERO_R2_BUCKET_NAME`, `MAIL_HERO_BACKUP_BUCKET_NAME`,
`MAIL_HERO_ACCESS_ISSUER`, `MAIL_HERO_ACCESS_AUDIENCE`, `MAIL_HERO_WEBHOOK_ALLOWED_HOSTS`,
`MAIL_HERO_INGEST_DAILY_MESSAGE_LIMIT`, `MAIL_HERO_INGEST_DAILY_BYTE_LIMIT`, `TODOFY_PUBLIC_HOST`,
`TODOFY_D1_DATABASE_ID`, `TODOFY_HOOKS_HOSTS`, `TODOFY_ACCESS_ISSUER`, `TODOFY_ACCESS_AUDIENCE`,
`DASHBOARD_PUBLIC_HOST`, `DASHBOARD_ACCESS_ISSUER`, `DASHBOARD_ACCESS_AUDIENCE`.

They are the rollback path: reverting the layout's merge commit on `main` brings the generators back, CI
redeploys Mail Hero, both Todofy Workers (together, as `todofy/docs/ci-cd.md` requires) and the dashboard
from them, and a generator refuses a missing one ("Invalid or missing CI setting"). So keep all of them
until every Worker has had at least one successful deploy and one full cron cycle (a day) on the new
layout, and delete them in a follow-up change only after that. A revert deploys the values in these
variables, not the committed ones: if a committed value changed since the merge, update its variable
before reverting. Without them, the only rollback is Cloudflare's `wrangler rollback`, which Todofy allows
only for both Workers to their pre-merge pair; Mail Hero or the dashboard alone may be rolled back that
way in an emergency.
