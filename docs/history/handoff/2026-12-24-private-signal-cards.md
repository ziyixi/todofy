# The error cards of private apps reach Home as a setting

Branch: claude/project-thread-dgfg7t
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was missing

Every public error has a card ([signal cards](2026-12-24-signal-cards.md)). A private app's card cannot be in the public
registry, since it says what can go wrong there, so its errors had only a code on Home.

## Changes

- `tools/service-catalog/signals.py --private` reads the `[[signals]]` of the private apps' `app.toml`, checks them beside the
  public cards and writes them as one text. The [Settings](../../ci-cd.md#settings) workflow puts it into Home's D1 as
  `private_signals`, from the private commit `main` pins; the pull request that moves the pin checks it with Home's own reader.
- `dashboard/worker/src/private-signals.ts` reads the text strictly. HomeState and `GetRegistry` join the cards to the registry's;
  a text Home refuses leaves the last one in force and is the item `setting_refused`.
- A private card lists the public errors that follow from it in `explains`, because a public card cannot name it as a cause.
- `completeness.py --private` asks of these cards what it asks of the public ones, with a baseline in the private repository.

## Evidence

- Unit tests of the generator, its findings, the reader, the kept version and the page's registry; the gate's command on a
  synthetic text; the workflow step's test.

## Left open

- The private apps' own cards come with the next move of the pin. Until then the text is empty.
