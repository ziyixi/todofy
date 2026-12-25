# Mailsort lifecycle v2

What happens to one mail in Mailsort after its classification, and what the owner's last word does to it. A pass of
the alarm (`mailsort/worker/src/pipeline.ts`) decides the mail and, in live mode, writes its priority label through the
ledger (`writes.ts`). The owner then moves or removes the label in Gmail, which the next pass reads as a verdict
(`feedback.ts`), or undoes a ledger entry (`api.ts` `undoLedgerEntry`). The rules and what they guarantee live in one
Lean file, [MailsortLifecycle.lean](MailsortLifecycle.lean). Nothing is generated from Lean: the Worker stays
hand-written and its test replays the traces Lean exports.

## Rules

- The first pass: in live mode the decision is `applied` and its automatic row goes out (the label added; P2–P4
  archive the mail, P1 keeps it in the Inbox). A 503 leaves the row `intended` for the next pass. In shadow mode the
  decision is `suggested` and nothing is written.
- A pass reads Gmail's history first. When the mail's priority labels changed, the verdict follows `feedback.ts`
  `judge`: moving mailsort's label to another is a correction to it, removing it a correction to "none", putting it
  back withdraws the Gmail verdict and clears `superseded`; a correction marks the replaced write `superseded`. Then
  the retries: an `intended` row the owner has since changed in Gmail fails (`mail_changed`), in shadow mode it fails
  (`mode_changed`), otherwise it goes out; a failed automatic row lowers its decision to `suggested`.
- An undo takes back an applied row the owner has not replaced in Gmail, in any mode: the label removed, the mail back
  in the Inbox, and `current_labels` updated. A missing row is `NOT_FOUND`; anything else is `NOT_UNDOABLE`.
- A repeated request ID answers the first answer and does nothing; a refused request leaves no record, so its repeat
  runs again.

## Guarantees

Lean proofs over every mail and event:

- `refused_changes_nothing`: a refused call changes nothing.
- `shadow_pass_never_writes_gmail`: a pass in shadow mode never changes Gmail labels or Inbox position.
- `pass_clears_intended`: every `intended` row is settled by a pass (written `applied` or failed).
- `undo_restores_mail`: an accepted undo marks the row `undone`, removes its Gmail label, and restores archived P2–P4
  mail to the Inbox.
- `superseded_not_undoable`: a write replaced by the owner in Gmail is refused (`NOT_UNDOABLE`) and changes nothing.

On every step of every exported trace the exporter also checks (`invariantsHold`): ledger rows are only added and
only move `intended` → `applied`/`failed` and `applied` → `undone`; a verdict confirms exactly the decided label;
nothing but an undo reaches Gmail in shadow mode; without the owner's own Gmail changes a mail never carries two
priority labels; a refused call changes nothing.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `MailsortLifecycle.lean`) and 55
traces: 11 stories (undos and their repeats, Gmail moves and withdrawals, moves before a retry, shadow-mode passes and
undos, mode switches, refused undo repeated, missing row) from five first passes (live, live with a failed first write,
and shadow, over several labels). Each holds the mail after the first pass and, after every event, the answer and the
mail: outcome, verdict, ledger rows, Gmail priority labels, Inbox and `current_labels`.
`//mailsort/worker/test:runtime_lifecycle-contract_test` plays every trace in workerd against the fake Gmail and model
and compares all of it.

Before writing the cases the exporter checks they have teeth: Workers that retry an automatic write the owner changed
in Gmail, undo a replaced write, refuse an undo in shadow mode, leave an undone mail archived, retry a write in shadow
mode, keep a withdrawn Gmail verdict, forget `current_labels` on an undo, leave a failed write's decision `applied`,
accept a second undo, keep `superseded` after the owner puts the label back, or run a repeated request again each
answer differently on at least one case.

`bazel test //contracts/mailsort-lifecycle-v2:check` runs the proofs (`contract_proofs`: warnings as errors, no
declared axioms, every theorem on `propext`, `Quot.sound` and `Classical.choice` only). Mailsort's replay runs in
Mailsort's own `check`. The toolchain runs on Linux and macOS, x86-64 and arm64 (`@lean_toolchain`); these targets are
skipped on other hosts.

Not covered: label merges and aliases, spam rescue, the unread batch, write limits, Gmail failures after the first
write, and a mail the owner archives or moves to the Inbox by hand.

## Versioning

Changing a rule is a new contract version (`mailsort-lifecycle-v3`), with its own cases. v2 replaced v1 (2026-12-25)
when the retired review-queue APIs (`ResolveReviewItem`, `SkipReviewItem`) were removed; nothing reads v1's cases any
more, so it is gone.
