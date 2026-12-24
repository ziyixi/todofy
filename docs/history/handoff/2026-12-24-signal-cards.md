# A card for every error: what it costs, who repairs it, what causes it

Branch: claude/project-thread-dgfg7t
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

An error's Chinese name, its explanation, who should repair it and whether it matters stood in five places: the README table of
`contracts/ops-v1`, Home's `labels.ts` and `alert-guidance.ts`, `app_only_signals` in each `app.toml`, and the policy of the
repair runs. A script compared some of them. A new app could report an error none of them knew, and nothing said what the
owner misses while it is on, so Home could not tell a nuisance from a loss.

## Changes

- `[[signals]]` in each app's `app.toml`, and once in a plugin's `plugin.toml` for the errors every app with the plugin can
  report: name, what the owner misses (`now`, `later`, `nothing`), how long to wait, who repairs it (itself, a T1 operation,
  the repair run, the owner), what else causes it, the dependency it is about and the test that provokes it. The format is in
  [service-catalog.md](../../service-catalog.md#signals); `tools/service-catalog/signals.py` reads and checks it.
- Home's Worker gets the cards as `registry-signals.ts` (written by `catalog.py`), checks them at build time and answers them in
  `GetRegistry`. Its pages take every name and every explanation from there. `alert-guidance.ts` and the names in `labels.ts`
  are deleted.
- `completeness.py` (rule PLATFORM) asks that each dependency has a card and each card a fault test. The cards without one are in
  `tools/service-catalog/signal_baseline.json`, which only shrinks.
- `tools/new_app.py` starts a service with a card and its fault test.
- The step in `private-check.yml` that compared the old lists with the repair rules is gone, since the lists are. Until Home works
  by the cards, a new code without a rule in the policy gets the policy's default for unknown codes.

## Evidence

- Unit tests of the format, of each finding and of the generated files; Home's Worker, page and workerd tests; the page check in
  Chromium at both widths; the new-app fixture.

## Left open

- The apps still give a `severity` of their own beside the card (`contracts/ops-v1`). The next change writes the codes of
  each app as types from its cards and takes the severity from them, so an unregistered code does not compile.
- Home still waits, joins and repairs by its policy. Working by the cards comes after the private apps have theirs.
- The baseline: each card on it needs a test that provokes the error.
