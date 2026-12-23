# Refresh mail date ranges and show late reports and unresolved deliveries

Branch: codex/h40-mail-status
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: mail-hero, todofy, mailsort

## Changes

- [Mail Hero](../../../mail-hero/README.md) and [Todofy](../../../todofy/README.md) share the React
  [calendar clock](../../../packages/ui-charts/README.md#many-records-over-time). Relative ranges in the inbox,
  delivery records and events move on a new local day. The visible page also checks every 15 minutes.
  A fixed range and a saved inbox page keep their original boundaries. The mail overview already refreshes.
- At the existing 26-hour threshold the digest and recommendation steps indicate age independently.
  A late digest names its generation day in the panel and full text, keeps any existing warning and lets the
  owner open the generation dialog. Reading the report never initiates generation.
- The delivery overview uses the alert query on the indexed set of unresolved letters. A replacement delivery
  removes the stopped count while in progress or after completion. Event counters and history stay unchanged.
  Only the description of `failed_delivery_count` changed in the API definition.

## Evidence

Eight assertions failed before repair. An overnight tab kept the previous cutoff. A late report was labelled
current and its recommendation looked normal. The old delivery count was 1, 1, 2, 2 across failure, resend,
another failure and successful delivery. It is now 1, 0, 1, 0, with both failures still in the event ledger.

The affected 80 Bazel targets passed across the full run and the focused rerun after test corrections, with
test-result caching disabled, two build jobs and one local test job. They cover Mail Hero, Todofy Web, shared charts,
CSS, Tasks parity and protocol format, lint, API lint and schemas. The protocol breaking check passed against
`a79c19a8`. Web unit tests passed 131 cases in Mail Hero and 115 in Todofy. Chromium checked both applications
at 390 and 1440 pixels. The existing Mailsort suite passed 131 cases, including the next-day overview.

## Integration

Run the branch checks before merging. After the ordinary release, verify the corresponding main revision and
reconciliation. All messages, dates and requests used synthetic fixtures. No production checks ran here.
