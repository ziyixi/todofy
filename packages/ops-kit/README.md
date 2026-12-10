# @ziyixi/ops-kit

The ops.catalog.v1 run ledger ([contracts/ops-v1](../../contracts/ops-v1/README.md),
`proto/ops/catalog/v1/op_catalog.proto`) and the operation rules every app's `Ops` entrypoint shares, compiled into
each app that answers `runOp` and `getOpRun`. It is a library, not a service: each app keeps its own `op_runs` table in
its own SQLite and its own operations.

## What it holds

- **Wire** (`src/wire.ts`): `parseRunOpInput` and `parseRunId` read inputs strictly with the contract's rules and throw
  `InvalidInput` (message `invalid_input`); `opRunAnswer` writes an OpRun in wire JSON; `isCatalogCode`, `opsError`,
  `opsCall`, `OPS_ERROR_CODES` and `OP_CATALOG_ERROR_CODES` keep rejections to ops-v1 codes.
- **Operations** (`src/operations.ts`): `OperationFacts` (one row of the app's operation table, which mirrors its
  app.toml `[[operations]]`); the retention and bounds (`RUN_RETENTION_MS` 30 days, `REFUSED_RETENTION_MS` 1 day,
  `MAX_RUNS`, `MAX_REFUSED`); `RECENT_BACKUP_MS`; the refusals in the order every app answers them:
  `viaRefusal` (`owner_home_only`), `backupNowRefusal` (`invalid_argument`, the app's own reason, `daily_cap`, `busy`,
  `recent_backup`) and `pauseRefusal` (`invalid_argument`, `until_too_far`); a pause in three meta rows
  (`activePause`, `applyPause`) and its effect end (`untilEffect`).
- **Ledger** (`src/ledger.ts`): `OpLedger` over a `LedgerSql` (a Store's `all`/`run`, or `durableSql(ctx.storage.sql)`)
  and the app's transaction. One `OpHost` per operation decides `refusal`, does `start` (counters when it is done at
  once), reports `progress` for a job-backed run and, for a pause, `effectUntil`. `finish` records a job's end once.
  `OP_RUNS_SCHEMA` is the table the app creates in its own migrations.

- **Credentials** (`src/credentials.ts`): OpsStatus.credentials, the fingerprints of the credentials an app holds
  that its app.toml marks for the offline copy (`VAULT_CREDENTIALS`, generated into the app's status source by
  `tools/service-catalog/catalog.py`, region `vault-credentials`). `credentialFingerprint` is the first 64 bits of
  SHA-256 over the label `todofy-credential-fingerprint-v1`, the app, the name and the value, one per line, in hex
  (async: `crypto.subtle`); `credentialFingerprints` leaves out a credential without a value; `heldSecrets` reads the
  named Worker secrets from the app's env. Home compares them with the offline copy's own fingerprints. The synthetic
  cases in `contracts/ops-v1/credential-fingerprints.json` hold this code and the offline copy's tool to one function.

## What stays in the app

The operation table (its rows generated from app.toml), each operation's own reasons and side effects, the backup job,
the transaction, the table's migration step, and the `Ops` entrypoint. An app's `op-runs.ts` builds an `OpLedger`
from its hosts and keeps the names its tests and callers import.

## Users

Every app with an `Ops` entrypoint: Mailsort, Watch, Personal MCP, Tasks, Storage, Links, Recall, Model Router and
Mail Hero. Mailsort, Watch, Personal MCP and Tasks run on `OpLedger`; the other five keep their own ledger tables and
passes (Mail Hero's `ops_runs` with its D1 read, Storage's `ref`, Links' and Model Router's `job`, Recall's `phase`)
and take the wire, refusal, pause and retention pieces from here. Each app's `OPERATION_TABLE` rows are generated
from its app.toml `run_op` operations (`tools/service-catalog/catalog.py`, region `operation-table`).

## Checks

`bazel test //packages/ops-kit:check`: the ledger on real SQLite (`node:sqlite`) with synthetic operations, the
refusal orders, the pause rows, the strict wire reading and the credentials' fingerprints against the contract's cases.
