# Storage key gate, append keys, the Mail Hero copy drill and copy checks

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- The Storage Worker answers a well-formed application key that is not in force with 401 before any Durable Object
  request (`storage/worker/src/machine-gate.ts`): each isolate keeps the unrevoked keys' digests from the object's
  `machineDigests` RPC, read at most once a minute and again at most once per 10 seconds for an unknown key. The
  refused count reaches the object with that read and shows as `machine_refused_today`, with `machine_auth_refused`
  (warning) at 100 in a UTC day. The Access comments in `infra/access.tf` say the Workers route exact paths; tests
  cover subpaths for Storage, Recall and Fleet.
- Storage keys have a third access, append (`ACCESS_APPEND`, `storage/worker/src/access.ts`): reads and creates, and
  revision-matched replacements only of keys matching the up to eight `update_keys` patterns set at creation
  (`WRITE_MODE_NOT_ALLOWED` otherwise). The console creates them; the two derived keys (the VPS backup's and the code
  backup's) are append keys without patterns, and the Worker's gate hashes both itself.
- Storage's monthly drill reads native snapshots (`storage/worker/src/drill-snapshot.ts`) and drills Mail Hero's copy
  file by file; `DRILL_EXCLUDED` names only the private application's copy. Mail Hero's restore drill stays declared
  pending (`handoff/mail-hero-copy-drill.md`): its copy's rotation retires the drilled snapshot within a week.
- `@ziyixi/backup-copy`: a job's first step checks the last complete copy (its manifest and up to three objects it
  names, with their sizes); files gone or changed raise `second_copy_missing` (`copy_missing`) on the TypeScript apps
  and on Home's own copy until a later check finds none.

## Next

- Live checks after release: `handoff/storage-drill-keys-acceptance.md`.
- Mail Hero's copy keeps the snapshot Storage's newest passed drill proved, then declares its drill by Storage:
  `handoff/mail-hero-copy-drill.md`.
- Todofy's Python copy (`todofy/worker/todofy/core/second_copy.py`) does not run the copy check yet; when it does, add
  `second_copy_missing` to `todofy/app.toml`.
- Storage's console cannot change a key's access or patterns: moving an application to an append key means creating
  one and revoking the old key.
