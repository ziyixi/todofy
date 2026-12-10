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

## What stays in the app

The operation table and its app.toml comparison test, each operation's own reasons and side effects, the backup job,
the transaction, the table's migration step, and the `Ops` entrypoint. An app's `op-runs.ts` builds an `OpLedger`
from its hosts and keeps the names its tests and callers import.

## Users

Mailsort and Watch. Storage, Personal MCP, Tasks, Links, Recall, Model Router and Mail Hero still carry their own
copies; each moves here in its own change (`.github/scripts/test_shared_code.py` counts what is left).

## Checks

`bazel test //packages/ops-kit:check`: the ledger on real SQLite (`node:sqlite`) with synthetic operations, the
refusal orders, the pause rows and the strict wire reading.
