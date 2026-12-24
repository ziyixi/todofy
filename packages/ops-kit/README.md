# @ziyixi/ops-kit

The ops.catalog.v1 run ledger ([contracts/ops-v1](../../contracts/ops-v1/README.md),
`proto/ops/catalog/v1/op_catalog.proto`), the operation rules and the ops-v1 answers every app's `Ops` entrypoint
shares, compiled into each app that answers `runOp` and `getOpRun`. It is a library, not a service: each app keeps its
own `op_runs` table in its own SQLite, its own operations and its own signals.

## Use

An app declares its `Ops` entrypoint and exports it from its Worker's main module; it writes no class:

```ts
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';

export const Ops = opsEntrypoint<Env>({
  status: (env) => state(env).opsStatus(), // written with writeStatus
  credentials: VAULT_CREDENTIALS, // optional: generated from app.toml
  setGuard: (env, input) => state(env).opsSetGuard(input), // optional: without it every input is refused
  runs: {
    // optional: capability op_catalog
    runOp: (env, input) => state(env).runOp(input),
    getOpRun: (env, runId) => state(env).getOpRun(runId),
  },
});
```

On the [service kit](../../docs/service-kit.md) this is the plugin `status`: `[plugins.status]` in app.toml and
`"//packages/ops-kit"` in the build file's `plugins`. The release then does not build without the exported `Ops`, and one
line in the app's fault tests asks for the status as Home does, while each thing it reads fails or is silent:

```ts
import { statusFaults } from '@ziyixi/service-test/status';

statusFaults('example', ['DB', 'BACKUPS']); // the app, and the bindings its status reads
```

A status that reads several parts (its own work, the backup, the second copy) joins them with `joinParts(...)`; every
plugin's part has the same shape, `{ counters, signals, lastBackupAt, jobs }`. A status whose modes say `maintenance` is
`down`. Three more things are the app's to say: an entrypoint bound once per app it speaks for (Fleet's `VpsOps`) gets the
binding's props as the second argument of `status`; `degrades(signal)` names the signals that leave the app's own health
`ok`; and `down` says that the app is down for a reason that is no mode.

## What it holds

- **Entrypoint** (`src/entrypoint.ts`, `@ziyixi/ops-kit/entrypoint`, apart because it imports `cloudflare:workers`):
  `opsEntrypoint(declaration)` is the class behind that declaration. It adds the credentials' fingerprints, reads
  runOp's and getOpRun's input strictly before the app is asked, takes an answer as it is or as an outcome
  (`{ ok }` or `{ error: code }`), and rejects only with ops-v1's codes; a status that fails is `unavailable`.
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
  `OP_RUNS_SCHEMA` is the table, which the backup kit's `backupHost` creates (Watch in its own migrations).
- **Jobs** (`src/jobs.ts`): the `OpHost` of an operation a job carries on (`backup_now`, `backup_verify`). `JobHost`
  is the app's side (its `facts` at the moment of the decision, `start` inside the ledger's transaction, the job's
  `progress`, and optionally why a run whose job is gone ended, `run_lost` without it); `jobOpHost` asks them in the
  ledger's order. `BackupNowFacts` (`configured`, `empty`, `active`, `lastComplete`) and `backupNowFactsRefusal(perUtcDay)`
  give backup_now's refusals over them (`backup_unconfigured` without the bucket, then `store_empty`), and
  `backupVerifyFactsRefusal(perUtcDay)` backup_verify's (`backup_missing` before the first complete backup).
- **Stateless** (`src/stateless.ts`, `@ziyixi/ops-kit/stateless`): `statelessStatus(app, SIGNALS, checks)`, the whole status of an
  app that holds no data: each signal is a check of its own configuration, which answers yes or no, or the names of what
  is wrong; they become the signal's metrics.
- **Answers** (`src/answers.ts`): runOp's and getOpRun's result on the `Ops` entrypoint, input read strictly in the
  Worker before the object is reached. `answerRunOp` and `answerGetOpRun` serve an object that throws its rejection
  (`not_found` for a run getOpRun does not know); `runOutcome` and `readOutcome` build an `OpRunOutcome` in an object
  that answers one (InvalidInput is `invalid_input`, LedgerFull is `unavailable`).
- **Status** (`src/status.ts`): ops-v1 `status()` and `setGuard()` for an app whose state lives in one SQLite object.
  `writeStatus(frame, read)` writes the store's modes, signals (in the contract's order, at most as many as it allows),
  counters and last backup, its health from its signals, and a down status with the frame's known modes and
  `status_unavailable` when the read throws or breaks the contract. A signal is a code with its numbers and never says
  how bad it is: `frame.cards` is the app's generated `src/signals.ts`, each code it may report with what it costs the
  owner (its card's `loss`, [Signals](../../docs/service-catalog.md#signals)), and the severity, the order and the health
  come from there. A code without a card does not compile. `causeMetrics` writes why into the numbers, `cause_<code>`:
  the eight most frequent error codes with their counts. `joinParts`, `statusTime`,
  `statusSignal`, `accessSignals` (`access_not_configured` with the settings that are wrong, from
  `ownerService(...).accessProblems(env)`) and `uiUrl` are its pieces. The guard is three meta rows (`GUARD_KEYS`): `setGuardRows(meta, input,
  now, shed, write)` reads the input strictly, and `ShedRules` (the jobs a shed defers and how far ahead its until may
  lie, contracts/ops-v1 `OPS_LIMITS.guardMaxAheadSeconds`, passed in by the app) is shed support; without it (`null`)
  a shed is `invalid_input` and the guard always reads normal. `activeShed`, `guardInForce`, `guardAnswer` and
  `normalGuard` read it.
- **Credentials** (`src/credentials.ts`): OpsStatus.credentials, the fingerprints of the credentials an app holds
  that its app.toml marks for the offline copy (`VAULT_CREDENTIALS`, generated into the app's status source by
  `tools/service-catalog/catalog.py`, region `vault-credentials`). `credentialFingerprint` is the first 64 bits of
  SHA-256 over the label `todofy-credential-fingerprint-v1`, the app, the name and the value, one per line, in hex
  (async: `crypto.subtle`); `credentialFingerprints` leaves out a credential without a value; `heldSecrets` reads the
  named Worker secrets from the app's env. Home compares them with the offline copy's own fingerprints. The synthetic
  cases in `contracts/ops-v1/credential-fingerprints.json` hold this code and the offline copy's tool to one function.

## What stays in the app

The operation table (its rows generated from app.toml), each operation's own reasons and side effects, the backup job
and the facts it reads, and what its `Ops` declaration names.
Its status keeps its own signals, counters and modes, and what a shed defers; its restore, ids, auth and HTTP stay
too. An app's `op-runs.ts` (`ops-catalog.ts` in some) holds the table and the hosts of its other operations, which
`backupHost` runs in the same ledger.

## Users

Every app with an `Ops` entrypoint. Mailsort, Watch, Personal MCP, Tasks, Links and Model Router run on `OpLedger`
through the backup kit's `backupHost`, which builds their backup_now (and backup_verify) with `jobOpHost`; Storage,
Recall, Mail Hero and Todofy keep their own ledger tables and passes (Mail Hero's `ops_runs` with its D1 read, Storage's
`ref`, Recall's `phase`, Todofy's `work`) and take the wire, refusal, pause and retention pieces from here. Each app's
`OPERATION_TABLE` rows but Todofy's are generated from its app.toml `run_op` operations
(`tools/service-catalog/catalog.py`, region `operation-table`).

They declare their `Ops` with `opsEntrypoint` and write status with `writeStatus` (`statelessStatus` in the Newsletter
console and the component gallery); Mail Hero writes its own class. Watch's guard sheds (`scheduled_checks`,
`daily_sweep`) and Mailsort's has no shed support; Mail Hero, Todofy and Personal MCP (a KV key) keep their own guards,
and the others have none. Home has no `Ops` and takes only backup_verify's refusal.

## Checks

`bazel test //packages/ops-kit:check`: the ledger on real SQLite (`node:sqlite`) with synthetic operations, the
refusal orders, the pause rows, the strict wire reading, the job host in a ledger, the declared entrypoint and its answers
in both shapes, the status writer and the guard with and without shed support, and the credentials' fingerprints against the
contract's cases. Each app's own tests (its ops-golden fixtures among them) still hold its answers byte for byte.
