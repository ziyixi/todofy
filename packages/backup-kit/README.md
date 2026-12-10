# `@ziyixi/backup-kit`

The backup steps that several TypeScript apps take in the same way, compiled into each app that uses them. It is
TypeScript source with no runtime dependency (Web Crypto and Streams only). It stays apart from
[`@ziyixi/backup-copy`](../backup-copy/README.md) so that a change here re-releases only the apps that use it.

## Verification (`backup_verify`)

`src/verify.ts` reads an app's newest complete backup back from its own bucket and checks every part against the
manifest. Home, Personal MCP and Tasks run it. It creates and deletes nothing, and it reports only counts and codes,
never content.

- `readParts(bucket, prefix, format, families)` reads the manifest and checks its own sums. It reads at most
  `MAX_MANIFEST_BYTES` (8 MiB). The manifest must be JSON of the app's `format`, and each family's rows and bytes must
  equal the sums of its parts. It allows at most `MAX_PARTS` parts (10,000). The `families` argument says where the app
  keeps its part lists:
  - Home: its tables.
  - Personal MCP: its tables and its KV keys.
  - Tasks: its `tasks` section's tables.

  `manifestParts` does the same for a manifest's text that the app has already read, such as its second copy.
- `verifyStep(bucket, parts, progress)` checks the next parts: up to `PARTS_PER_STEP` (20) of them or `STEP_BYTES`
  (16 MiB), and always at least one. A part must exist, have the manifest's size and SHA-256, and gunzip to the
  manifest's number of rows, one line each. A part of another size is not read. Every part is checked even after a
  problem. Problems are counted by code, and the first one becomes the run's code.
- `startProgress()` gives a run's progress before its first step. `verifyEnd(progress, stopped)` gives its problems and
  code at the end.
- `verifyOps(last, severity)` gives the Ops view:
  - the counters `backup_verify_at_ms`, `backup_verify_ok` and `backup_verify_backup_at_ms`;
  - while the run failed, the signal `backup_verify_failed`.

The app keeps the run itself:
- which backup it checks, fixed when the run starts;
- where its progress is stored;
- when its steps run (its Alarm, a step every `CONTINUE_MS`, never while a backup job runs);
- what happens after a failed read: try again `VERIFY_RETRY_MS` later, and end the run `storage_error` after
  `VERIFY_ERRORS` failures in a row;
- how the run's end reaches its run ledger or operation queue.

Codes: `manifest_missing`, `manifest_invalid`, `too_many_parts`, `part_missing`, `sha256_mismatch`, `rows_mismatch`.
The app adds `storage_error` and `backup_unconfigured`.
