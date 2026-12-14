# Backup contract cases

The backup cleanups' contract tests import [`cases.mts`](cases.mts) as test tooling. It reads the cases
[contracts/backup-retention-v1](../../contracts/backup-retention-v1/README.md) builds with Lean and the registry
`implementations.json`: `cleanup(id)` is a cleanup's entry, `checkCases` judges the copies a cleanup deleted in each scene
against the copies the contract lets it delete, and `prefixBackups` lays each scene out in the layout most cleanups share
(`backups/<job start>/`, complete once its manifest exists) on an R2 bucket in memory. Each test keeps what is its own:
how its application names and marks copies, and how it calls its cleanup. Its own checks run with:

```sh
bazel test //tools/backup-contract:check
```

The cases file (`cases.json`) is built, never committed. Under Bazel it sits beside `implementations.json`. An
application's own test run outside Bazel (its `vitest run`) reads the last built one instead, so
build it first and again after `BackupRetention.lean` changes; a file from an older statement is refused:

```sh
bazel build //contracts/backup-retention-v1:cases   # writes bazel-bin/contracts/backup-retention-v1/cases.json
```
