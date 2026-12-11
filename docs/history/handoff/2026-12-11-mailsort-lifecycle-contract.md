# Hold one Mailsort mail's lifecycle to a Lean contract

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `contracts/mailsort-lifecycle-v1/MailsortLifecycle.lean`: what happens to one mail after its classification. The
  first pass (live, live with a 503 on the first write, shadow); a pass (Gmail history read into `current_labels` and
  `feedback.ts` judge, then the retries with `mailChanged` and the gate); the owner's Gmail move; a legacy review item,
  its answer (verdict, item, the standing automatic label undone, the owner's row written in live mode) and skip; an
  undo; a mode change; a repeated request ID (an answered one replays, a refused one runs again).
- Proved for every mail and event: a refused call changes nothing; a skip writes nothing; a settled review item stays
  as it is, so an accepted answer is the only one; an answer other than the automatic label leaves no automatic write
  waiting. Checked on every exported step: rows only move intended→applied/failed and applied→undone; nothing but an
  undo reaches Gmail in shadow mode; no automatic write goes out after the owner's review answer chose otherwise; a
  verdict confirms exactly the decided label; without owner Gmail changes a mail never carries two priority labels.
- 80 traces (405 events); the exporter refuses unless each of 17 planted broken Workers is caught and every answer
  kind appears. `//mailsort/worker/test:runtime_lifecycle-contract_test` replays every trace in workerd and compares
  each answer, the decision, ledger rows, review item, Gmail labels, Inbox and `current_labels`.
- One gap fixed in `mailsort/worker/src/api.ts` choose (`writes.ts` `cancelAutomatic`): a "none of them" answer (or an
  answer given in shadow mode, with live back before the next pass) left an automatic write that had hit a 503
  `intended`, and the next live pass wrote the label the owner had turned down. An answer other than that label now
  fails the waiting write (`owner_chose`). Only legacy review items reach it today.
- `runtime_labels_test` flaked because the pass and the review answer shared one clock reading, so the two ledger rows
  had equal `create_time` and `ORDER BY create_time, id` (random IDs) came back in either order. The test now advances
  its clock before the answer; no code change.

## Remaining (next branch)

- A review answer given after an owner's Gmail change that no pass has read yet adds the chosen label beside the
  owner's: owner rows record no base labels, so they replace no other priority. Decide whether owner rows should
  replace other priorities.
- Not modelled: label merges and aliases, spam rescue, the unread batch, write limits, Gmail failures after the first
  write, flow counters, Inbox changes the owner makes by hand.

## Evidence

- Local Bazel (cloud container): `//contracts/mailsort-lifecycle-v1:check`, the replay test (81 tests, about 13 s),
  `//mailsort/...` without `exclusive`, `smoke` and `cpu` tags (49 tests, lint and typecheck included),
  `runtime_labels_test` four runs in a row, `//contracts/...`, `//tools:check` and `//.github/scripts/...` pass.
- With the `cancelAutomatic` call removed the replay fails (traces with a failed first write), so the cases hold the
  fix.
