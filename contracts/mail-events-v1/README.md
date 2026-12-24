# Mail events v1

What the owner may do to a Todofy mail event. Todofy's ledger (`todofy/worker/src/runtime/ledger.ts`) moves every
mail event through states as it summarizes it; an event that stops for the owner offers two actions, retry the summary
or dismiss the event (`core/vocab.ts`'s `allowedActions`, applied by the coordinator's `applyReconcile`). The rules and
what they guarantee live in one Lean file, [MailEvents.lean](MailEvents.lean). Nothing is generated from Lean: `vocab.ts`
stays hand-written and its test runs the cases Lean exports.

## Rules

- A canary event offers nothing: it ends by itself.
- A failed summary offers a retry, unless its body was flagged for review (`mail_needs_review`): retrying cannot make
  that body summarisable.
- An event that needs the owner at once (`failed_summary`, or a legacy `todo_unknown`) offers a dismissal.
- In that order: retry first, then dismiss. Nothing else offers anything.
- A retry moves the event back to `pending`; a dismissal moves it to `ignored`. `complete` and `ignored` are finished.

## Guarantees

Lean proofs over every state, code and canary flag:

- `terminal_offers_nothing`, `dismiss_final`: a finished event offers no action, and a dismissed event is finished,
  so it is never offered again (the ledger also drops a finished event's body); `retry_reopens`: a retried one is
  not finished, so the worker summarizes it again.
- `attention_has_exit`: every event that needs the owner at once can be dismissed.
- `retry_only_failed`: a retry is offered only for a failed summary whose body was not flagged, never on a canary.
- `canary_untouched`, `actions_need_attention`: a canary offers nothing, and only an event that needs the owner offers
  anything.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `MailEvents.lean`), every stored state,
the finished and attention states, where each action moves an event, and 54 cases: each state with
`mail_needs_review`, no code and `other`, as a canary or not, with the actions it offers in order.
`//todofy/worker/test:unit_test` (`mail-events-contract.test.ts`) checks `allowedActions` on every case (`other` stands
for every code but `mail_needs_review`, and each is checked) and that `EventState`, `TERMINAL_STATES`,
`ALWAYS_ATTENTION_STATES` and the actions are the contract's.

Before writing the cases the exporter checks they have teeth: rules that retry a flagged body, offer actions on a
canary, let the owner dismiss a finished event, cannot dismiss a lost task call, retry a lost task call or list dismiss
first each answer differently on at least one case.

`bazel test //contracts/mail-events-v1:check` runs the proofs (`contract_proofs`: warnings as errors, no declared
axioms, every theorem on `propext`, `Quot.sound` and `Classical.choice` only). Todofy's test runs in Todofy's own
`check`. The toolchain runs on Linux and macOS, x86-64 and arm64 (`@lean_toolchain`); these targets are skipped on
other hosts.

Not covered yet: the coordinator's own moves (`pending` → `summarizing` → `complete`, `failed_summary` or `ignored`)
and the owner action's replay and version checks, which run on D1.

## Versioning

Changing a rule is a new contract version (`mail-events-v2`), with its own cases. Adding a state to the ledger fails
the test until the contract names it.
