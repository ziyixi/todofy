# A change put back by hand leaves the list of changes in effect

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Home listed every run of an operation undone by hand (`undo = "manual"`) as in effect 「直到你恢复」 until the ledger dropped
it after 180 days: sorting switched off and on again showed both runs, a batch restored once stayed listed, and each
daily brief spoke because of it (`change_until_restored`). Nothing told Home that a change had been put back. No new
version of ops-v1 was needed: an app's status already says which mode it is in.

## Done

- **The declaration** (`app.toml` `[[operations]]`): `effect_mode`, optional, names the mode of the app's ops-v1 status
  that is true while the change holds. Mailsort's `mode_off` names `sorting_off`.
- **Home's ledger** (`dashboard/worker/src/guardrails/ledger.ts`): a manual run is a change in effect only with an
  `effect_mode`. Each status read marks it undone once the app, after the run, no longer shows the mode, whoever put it
  back: the opposite operation or the owner in the app's settings.
- **Never listed any more:** `mode_live`, `restore_trash`, `newsletter_notion_retry` and `switch_quota_plan`; they leave
  nothing to put back. How they are approved and run is unchanged.

No table or API changed. Runs already in the ledger follow the same rules from the first status read after the release.

## Checked

Unit tests of the ledger, the registry and the catalog, Mailsort's declarations against its code, and Home's runtime test
of a run switched off by Home and on again in the app.

## After the release

- Home's 事项 page and the next brief list no change that was put back before.
