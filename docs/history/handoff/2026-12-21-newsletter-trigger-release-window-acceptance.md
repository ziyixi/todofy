# Newsletter trigger release window: natural-run checks

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: newsletter, platform
Check: owner: verify Newsletter trigger defers cleanly during release window

What changed is in `docs/history/handoff/2026-12-11-newsletter-trigger-release-window.md`.

## Remaining

- 2026-12-11: the first hourly invocation after the release (08:00 or 09:00 PT) sends that day's ready edition once;
  the console shows `provider_accepted` for 2026-12-11 and Fleet's `newsletter-daily` row returns to ready.
- 2026-12-12: the 06:00 run delivers as before; the 07:00–09:00 invocations end at once with no second send
  (one accepted delivery for the date).
- The next VPS release that overlaps a run: the Job succeeds and the mail goes out.

## Disposition

The outstanding checks moved to `handoff/newsletter-live-checks.md`. Consolidation does not establish live acceptance.
