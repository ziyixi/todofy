# Owner-run backup tool pieces

Five apps have an owner-run backup tool, `<app>/tools/backup-restore.ts`: the links app, Mailsort, Personal MCP,
Tasks and Watch. Each tool imports [`restore-kit.mts`](restore-kit.mts) for the steps they all take:

- **Options.** `option` and `required` read the command line. `bucketOf` checks a bucket name.
- **Wrangler.** `wranglerOf` runs the app's own wrangler, or the command line given with `--wrangler`, in the app's
  directory. It uses `--remote`, or `--local` with `--persist-to`. Wrangler's output is never echoed.
  - `bucketThrough` wraps an R2 bucket: `get` writes an owner-only file, `put` uploads, `has` checks whether a key is
    there.
  - `d1Query` runs one `d1 execute --json` against the restore target's `--config`.
- **Choosing a backup.** `chosenBackup` takes `--backup <prefix>`, or the backup that the bucket's `latest.json` names.
  `fetchParts` fetches only keys inside that prefix.
- **Owner-only files outside the repository.** `privateDirectory` creates a download directory and `privateText`
  writes an output file. Neither will write inside the repository, and `privateText` never overwrites a file.
- **Checking parts.** `familyRows` reads a family's gzip NDJSON parts from a download and checks each one against its
  manifest entry: present, SHA-256, readable, row count, row width and the family's total. It also refuses a key that
  would leave the directory or the backup.
- **D1 restores** (the links app and Tasks):
  - `sqlLiteral` and `MAX_STATEMENT_BYTES` build the INSERTs.
  - `restoreConfig` writes the restore target's wrangler config: only the new database, under the committed account,
    with this checkout's migrations. It refuses the production database.
  - `d1Commands` gives both tools their `download` and `config` commands. `download --out` fetches the chosen
    backup's manifest and the parts of the tool's manifest section into a private directory, then checks them with
    the tool's own `readBackup` and prints one `PASS` line per table. `config` writes `restoreConfig`'s file. Each
    tool passes its directory (`appDirectory`), bucket, manifest section, backup prefixes and `readBackup`.
- **Running.** `runTool` dispatches the commands and prints `<command> PASS` or `FAIL`. A `RestoreError`'s message is
  printed after `FAIL:`; any other failure prints only a fixed line.

Each tool keeps what is its own: its manifest's shape and format, its restore order and rules, and its other commands
(the D1 tools' `sql` and `verify`). Model Router's tool reads a different layout (daily pages and bodies, its own error
codes) and does not use the kit.

The tools' tests carry `:lib` in their runfiles, and their type checks read `:types`. The kit's own checks run with:

```sh
bazel test //tools/backup-restore:check
```
