# An application reports only errors that have a card

Branch: claude/project-thread-dgfg7t
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

Every error had a card ([signal cards](2026-12-24-signal-cards.md)), but the code that raised it still said how bad it is, so
the same error could weigh differently on the card and in the status, and a code without a card went unnoticed until Home
met it.

## Changes

- The catalog writes each application's codes with their `loss` into its `src/signals.ts` (`tools/service-catalog/signals.py`).
  `writeStatus` and `statelessStatus` take them (`@ziyixi/ops-kit`); a signal is a code with its numbers, and another code does
  not compile. The severity on the wire, the order and the health follow from the card. The plugins (`backup-kit`,
  `backup-copy`) give only codes too, Fleet's own statuses and the Newsletter's ops file read the cards the same way.
- Home takes how bad an application's error is from its own copy of the card. An error of which the owner misses nothing
  opens no item, but it still explains another one: mail that waits because the owner paused sending wakes nobody.
- A card needs a status that can carry its error: the catalog refuses cards of an application without one.
- The Newsletter's run tells a used-up subscription (`quota`) from too many requests (`rate_limit`), and Model
  Router's `model_execution_unknown` says which provider's calls are lost.

## Evidence

- Unit tests of every changed application, the kits and the generator; the golden statuses; typecheck of all Workers.
- Three independent reviews of the whole change; what they confirmed is fixed in it.

## Left open

- The wire still carries `severity`; it goes once no reader needs it. So do the levels Home still gives its own errors in
  code (its ticks, the account's limits, the canary, GitHub Actions).
