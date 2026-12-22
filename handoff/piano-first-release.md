# The piano app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: piano, storage, dashboard
Check: owner: none; an agent records the login application and the namespace, and tries a real score

## Remaining

1. The first deploy waits for the bucket `piano-backups` and for the login application, which Infra auto apply creates
   after the first reconcile that misses them.
2. Record the login application's audience and the namespace of `PianoState`, as the money app's first release did:
   `config/resources.toml`, `infra/ids.tf`, `piano/wrangler.toml`, `piano/deploy/deploy-vars.mjs` (guard `'strict'`), and
   take `piano` out of `FIRST_DEPLOY_PENDING` in `tools/service-catalog/inventory.py`.
3. Add a real score on the live page, open it on a second device, and start it once without a network.

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
- Never tried on an iPad itself: the pencil, a pedal, the screen that stays on, the metronome's sound with the silent
  switch on ([web/README.md](../piano/web/README.md)).
