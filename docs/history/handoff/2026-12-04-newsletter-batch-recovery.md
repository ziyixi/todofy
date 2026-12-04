# Home: recover a Newsletter batch item once its own records are gone

Branch: claude/project-thread-mbre6k
Status: merged
Archived: 2026-12-04

## Why

After #252 both quarantined 2026-11-19 Notion pages cleared on the 08:18 PT read (2026-12-04), and Fleet stopped
sending `newsletter_side_effect_unknown`. Home's inbox item for it stayed active: an absent condition counts as
recovered only by the strip's own rule, and for a Newsletter batch that rule waits for a status without
`unknown_revision` and with `unknown_count` 0. The engine now always reports a revision, and five interrupted
activities (which never warn) keep the count above 0, so the item could never recover, never pass the ops round's
`verified` (`condition_present`) and never close by itself.

## Done

- `attention-state.ts newsletterBatchCleared`: a side-effect batch has cleared when Fleet's side-effect counters
  (`unknown_delivery`, `unknown_packets`, `unknown_notion_entities`, `unknown_notion_versions`) are all 0; the older
  `newsletter_unknown` batch, and a status that does not classify its records, when `unknown_count` is 0.
- `state.ts projectInbox` uses it, on a fresh and successful Newsletter status read, for the inbox only. The strip's
  rule, which keeps a dismissed batch through a zero count, is unchanged.
- `dashboard/docs/design.md` §11 names the exception.
- Tests: the rule's unit cases; a HomeState run where the item stays active while a Notion record is counted and turns
  inactive (recovery time recorded) once only interrupted activities remain.

## After release

- Home's next digest should mark the Newsletter item inactive; the ops round's `verified`, or Home's own close after
  six hours away, then closes it. Close the Newsletter line in `handoff/ops-live-checks.md` once it is closed.

## Merge order

Independent of the private repository. Releases Home (Cloudflare Worker) only; scoped to the Newsletter batch codes so
it does not touch the recovery-close logic other items use.

## Evidence

- CI on the branch: all Bazel lanes and the CI gate green (the dashboard tests need the generated protos, so they run
  there; the first run caught the items-store test target missing the Newsletter status fixture, now listed).
- Independent review (rule against Fleet's and the engine's counters, the HomeState path, the tests, the docs): no code
  defect; the follow-up line in `handoff/ops-live-checks.md` now names both conditions of the old rule and points here.
