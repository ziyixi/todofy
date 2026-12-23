# Confirm and stop unread mail sorting and name affected apps on Home

Branch: codex/h51-mail-overview
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: mailsort, dashboard

## Done

- The unread card reads the first page of the existing Gmail listing before asking the owner to start. Only the
  count reaches the browser. A longer list uses Gmail's estimate, or the count on the first page as a lower bound.
  No start follows a cancellation, an empty result or a failed preview.
- 停止整理 identifies the selected batch by its etag and runs between passes. A write already sent finishes recording
  its result. The stop ends the scan, removes only the batch's own remaining queue entries, and cancels its outstanding
  write intents. Confirmed changes and ordinary automatic intake stay intact. Schema 14 records which entries the
  batch added. Existing entries default to retained.
- The first line on Home names up to two affected apps, interruptions first. The names open the same details as the
  fourteen-day chart. The existing clock tests cover both the backup and jobs charts.

## Merge order

- Includes the earlier shared chart change from main. No service setting or model route changed.

## Evidence

- Before the change, eight synthetic cases failed. The preview and stop methods were absent, no count was offered
  before a start, no stop was possible, and the first line on Home offered no app to open.
- On macOS, with test caching disabled and two build jobs, all 39 targets passed across Mailsort, Home web, proto
  lint and API lint, CSS and Tasks parity. The browser checks used synthetic data at 1440 and 390 px. The new tests
  include 529 unread messages, a stale stop against a new batch, an overlapping automatic queue entry, an unfinished
  Gmail intent and a stop while the simulated Gmail write was awaiting its answer.
- All eight checks for the follow-up changes passed, including schema freshness, an older database's migration,
  unusable estimates and a failed preview. The final suites ran 177 Mailsort Worker unit cases, 143 Worker runtime
  cases, 131 Mailsort web cases and 436 Home web cases. Proto compatibility passed against the merged main base.
  No live mailbox or model was used.

## After release

- Read the two pages at phone width. Leave the live mailbox alone. A confirmation never runs as a deployment step.
