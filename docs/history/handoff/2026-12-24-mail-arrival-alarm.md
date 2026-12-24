# Mail that stops arriving is noticed within the hour

Branch: claude/project-thread-dgfg7t
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

The first part of the new alarm and repair design the owner approved on 2026-12-24. Until now Mail Hero reported a dead
intake only after 36 hours without a mail (`inbound_silent`), since the daily canary does not come through the intake.

## Done

- `proto/mailsort/tiers/v1` has `CountArrivals`: how much sorted mail Gmail received after a time. Mailsort answers it from
  its decisions, as a count and a time.
- Mail Hero's status asks it through the `TIERS` binding once half an hour is quiet (`worker/src/source-gap.ts`). At least 3
  mails, the first over 30 minutes ago, make `inbound_silent` critical with `missed`. No answer from Mailsort is no alarm;
  the 36 hour warning stays.
- Tests: Mailsort's count, the gap's rules, the golden status, and a fault test that breaks the way in and mends it.

## After the release

- Mail Hero may be released before Mailsort: the call then fails and nothing is reported.
- Home shows no `inbound_silent` on a normal day.
