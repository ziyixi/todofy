# Mailsort lifecycle v1

What happens to one mail in Mailsort after its classification, and what the owner's last word does to it. A pass of
the alarm (`mailsort/worker/src/pipeline.ts`) decides the mail and, in live mode, writes its priority label through the
ledger (`writes.ts`). The owner then moves or removes the label in Gmail, which the next pass reads as a verdict
(`feedback.ts`); answers or skips a legacy review item (`api.ts` `resolveReviewItem`, `skipReviewItem`); or undoes a
ledger entry (`undoLedgerEntry`). The rules and what they guarantee live in one Lean file,
[MailsortLifecycle.lean](MailsortLifecycle.lean). Nothing is generated from Lean: the Worker stays hand-written and its
test replays the traces Lean exports.

## Rules

- The first pass: in live mode the decision is `applied` and its automatic row goes out (the label added; P2-P4
  archive the mail, P1 keeps it in the Inbox). A 503 leaves the row `intended` for the next pass. In shadow mode the
  decision is `suggested` and nothing is written.
- A pass reads Gmail's history first. When the mail's priority labels changed, the verdict follows `feedback.ts`
  `judge`: moving mailsort's label to another is a correction to it, removing it a correction to "none", putting it
  back withdraws the Gmail verdict; a correction resolves a pending review item and marks the replaced write
  `superseded`. Then the retries: an automatic row the owner has since changed in Gmail fails (`mail_changed`), in
  shadow mode a row fails, otherwise it goes out.
- An answer to a pending review item records the verdict (`confirmed` exactly when it is the decided label) and
  resolves the item. An answer other than the decided label fails an automatic write still waiting for Gmail
  (`owner_chose`, in any mode). In live mode the standing automatic label is undone and the chosen one written as the
  owner's row. A skip changes the item's state alone. An item already settled answers `ALREADY_RESOLVED`; no item is
  `NOT_FOUND`.
- An undo takes back an applied row the owner has not replaced in Gmail, in any mode: the label removed, the mail back
  in the Inbox. Anything else is `NOT_UNDOABLE`.
- A repeated request ID answers the first answer and does nothing; a refused request leaves no record, so its repeat
  runs again.

## Guarantees

Lean proofs over every mail and event:

- `refused_changes_nothing`: a refused call changes nothing.
- `skip_writes_nothing`: a skip writes no verdict, no ledger row and nothing in Gmail.
- `settled_item_stays`, `answer_settles`: a review item once answered, skipped or resolved by a Gmail change stays as
  it is through every event, so an accepted answer is the only one.
- `answer_cancels_automatic`: an answer other than the automatic label leaves no automatic write waiting, so no later
  pass can write the label the owner turned down.

On every step of every exported trace the exporter also checks (`invariantsHold`): ledger rows are only added and
only move `intended` → `applied`/`failed` and `applied` → `undone`; a settled item never changes; a verdict confirms
exactly the decided label; nothing but an undo reaches Gmail in shadow mode; no automatic write goes out after the
owner's review answer chose another label; without the owner's own Gmail changes a mail never carries two priority
labels.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `MailsortLifecycle.lean`) and 80
traces: 16 stories (answers and their repeats, skips, Gmail corrections before and after a review item, undos, "none
of them", shadow mode, a refused request repeated) from five first passes (live, live with a failed first write, and
shadow, over several labels). Each holds the mail after the first pass and, after every event, the answer and the mail:
outcome, verdict, ledger rows, review item, Gmail priority labels, Inbox and `current_labels`.
`//mailsort/worker/test:runtime_lifecycle-contract_test` plays every trace in workerd against the fake Gmail and model
and compares all of it.

Before writing the cases the exporter checks they have teeth: Workers that accept a second answer or an answer after a
skip, keep the automatic label beside the owner's answer, let a later pass write the label the owner turned down,
retry an automatic write the owner changed in Gmail, undo a replaced write, leave the item pending after a Gmail
correction, write the owner's answer or retry a write in shadow mode, refuse an undo in shadow mode, archive a P1
answer, keep a withdrawn Gmail verdict, leave an undone mail archived, confirm by the item's suggestion, forget
`current_labels` on an undo, resolve the item by a Gmail move alone, or run a repeated request again each answer
differently on at least one case.

`bazel test //contracts/mailsort-lifecycle-v1:check` runs the proofs (`contract_proofs`: warnings as errors, no declared
axioms, every theorem on `propext`, `Quot.sound` and `Classical.choice` only). Mailsort's replay runs in Mailsort's
own `check`. The toolchain is Linux x86-64 only (`@lean_toolchain`), so these targets are skipped on other hosts.

Not covered: label merges and aliases, spam rescue, the unread batch, write limits, Gmail failures after the first
write, the flow counters, and a mail the owner archives or moves to the Inbox by hand. A review answer given after a
Gmail change no pass has read yet adds the chosen label beside the owner's (owner rows replace no other priority):
the traces include it, and the one-label check excludes traces with the owner's own Gmail changes.

## Versioning

Changing a rule is a new contract version (`mailsort-lifecycle-v2`), with its own cases.
