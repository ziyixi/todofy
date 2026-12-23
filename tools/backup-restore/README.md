# Owner-run backup tool pieces

Apps with an owner-run backup tool keep it in `<app>/tools/backup-restore.ts`. Apps that restore an empty D1
database automatically use [`d1StoreHost`](../../packages/backup-kit/README.md#a-d1-database-that-restores-itself).

An app whose store is a Durable Object backed up by `@ziyixi/backup-kit` (Mailsort, Personal MCP, Watch) has a tool of one
call: [`object-kit.mts`](object-kit.mts)'s `objectTool` with its manifest's format and its bucket gives it `download`,
`verify`, `sqlite` and `upload`. The restore runs inside the object, so the tool only moves and checks copies. For
Watch it also moves the files the manifest names (`evidence/`), each checked by its size and SHA-256.

Every tool stands on [`restore-kit.mts`](restore-kit.mts), the steps they all take:

- **Options.** `option` and `required` read the command line. `bucketOf` checks a bucket name.
- **Wrangler.** `wranglerOf` runs the app's own wrangler, or the command line given with `--wrangler`, in the app's
  directory. It uses `--remote`, or `--local` with `--persist-to`. A remote target's output is never echoed; when a
  command against a local target fails, the end of wrangler's standard error is printed.
  - `bucketThrough` wraps an R2 bucket: `get` writes an owner-only file, `put` uploads, `has` checks whether a key is
    there.
  - `d1Query` runs one `d1 execute --json` against the restore target's `--config`.
- **Choosing a backup.** `chosenBackup` takes `--backup <prefix>`, or the backup that the bucket's `latest.json` names.
  `fetchParts` fetches only keys inside that prefix.
- **Owner-only files outside the repository.** `privateDirectory` creates a download directory and `privateText`
  writes an output file. Neither will write inside the repository, and `privateText` never overwrites a file. Tasks'
  annual goals import (`tasks/tools/prepare-goals-import.ts`) writes its SQL with it too.
- **Checking parts.** `familyRows` reads a family's gzip NDJSON parts from a download and checks each one against its
  manifest entry: present, SHA-256, readable, row count, row width and the family's total. It also refuses a key that
  would leave the directory or the backup.
- **D1 restores from an owner-run tool**
  - `sqlLiteral` and `MAX_STATEMENT_BYTES` build the INSERTs.
  - `restoreConfig` writes the restore target's wrangler config: only the new database, under the committed account,
    with this checkout's migrations. It refuses the production database.
  - `d1Commands` gives the D1 apps' tools their `download` and `config` commands. `download --out` fetches the chosen
    backup's manifest and the parts of the tool's manifest section (its tables, and its `files` if it has any) into a private directory, then checks them with
    the tool's own `readBackup` and prints one `PASS` line per table. `config` writes `restoreConfig`'s file. Each
    tool passes its directory (`appDirectory`), bucket, manifest section, backup prefixes and `readBackup`.
- **Running.** `runTool` dispatches the commands and prints `<command> PASS` or `FAIL`. A `RestoreError`'s message is
  printed after `FAIL:`; any other failure prints only a fixed line.

The D1 apps' tools keep what is their own: their manifest's shape and format, their restore order and rules, and their
other commands (`sql` and `verify`).

The tools' tests carry `:lib` in their runfiles, and their type checks read `:types`. The kit's own checks run with:

```sh
bazel test //tools/backup-restore:check
```
