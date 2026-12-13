# Ops brief states who handles each item; Storage names a failed drill and retries it after a release

Branch: claude/project-thread-80tqtc
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Owner 2026-12-13: Duet's full read listed M-49 (Storage `restore_drill_failed`, opened 12:00:52Z) as "the ops round
  recommends changing code" an hour before the scheduled fix run took it, and passed on plans' vague advice. Live
  facts: Storage's counters showed 10 apps with a passed drill and none for the KV store, so the failed drill is the
  KV store copy's (`no_backup`, fixed by #624, released 12:09Z); a failed drill is retried only a day after it failed.
- Home's brief (`dashboard/worker/src/items/brief.ts`, `proto/dashboard/ops/v1/ops_agent.proto`): each item waiting for
  the owner carries `opened_at` and `handler` (`fix_run` with `next_fix_run_at` when the next fix run's handout takes
  it, `owner` otherwise); each fix-run entry its item's `state` now and, set aside, `until`; `fixes.next_run_at`. The
  guardrails' read-only `fixRunOutlook` says what the next handout takes (`gate-round.ts`). The private policy's Duet
  prompts (version 7) state these facts and no advice.
- Storage (`storage/worker/src/drill.ts`): `restore_drill_failed` names each failed app (`app_<app>`) and finding
  (`reason_<reason>`) within ops-v1's 12 metrics; a failed drill is tried again at once under a newer deployment
  (each result keeps its `BUILD_SHA`), so a fix's release proves it within the next Alarm.
- Not done: letting Home approve a code change whose scope is an app folder that only holds some guarded files (such
  as `storage`) was blocked as a change to the owner's oversight; such items still go to the fix runs' explain list.

## After release

- Storage's release retries the KV store copy's failed drill at its next Alarm; M-49's condition clears when it passes,
  or the item's evidence names the app and the finding.
- The next brief lists `handler` on items waiting for the owner and `state` on fix-run entries.
