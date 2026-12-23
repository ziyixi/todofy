# The piano app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: piano, storage, dashboard
Check: owner: none; an agent looks at Home's backup items for piano after four days

## Done

- 2026-12-22, on the live page: a made-up score was added, read, written on and practised, and came back whole to a
  browser whose own copy had been deleted.

## Remaining

1. A start of the live page without a network (the service worker is tested, but was not tried there).

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
- Never tried on an iPad itself: the pencil, a pedal, the screen that stays on, the metronome's sound with the silent
  switch on ([web/README.md](../piano/web/README.md)).
- Never tried with a real photograph of an open book: only simulated ones were read.
