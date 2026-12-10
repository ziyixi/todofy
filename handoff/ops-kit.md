# Shared ops run ledger (packages/ops-kit)

Branch: claude/project-thread-b2kqyz
Status: in-progress
Updated: 2026-12-10

## Done

- `packages/ops-kit` (`@ziyixi/ops-kit`): the ops.catalog.v1 pieces every app had copied.
  - `wire.ts`: strict input parsing (`parseRunOpInput`, `parseRunId`), `isCatalogCode`, `opsError`, `opsCall`, the
    error-code lists, `inputKey`, `utcDay` and `opRunAnswer` (the codec-written answer).
  - `operations.ts`: retention and bounds (30 days started, 1 day refused, 1,000 of each, 20-hour recent backup),
    `OperationFacts`, `viaRefusal`, `backupNowRefusal`, `pauseRefusal`, `untilEffect` and the pause meta helpers
    (`activePause`, `applyPause`).
  - `ledger.ts`: `OpLedger` over an `op_runs` table (`OP_RUNS_SCHEMA`, `durableSql`): idempotent per run_id
    (`run_id_reused` for another input), refusal order, pruning, `LedgerFull` bounds, settling an operation's open
    runs before it starts, `finish` (counters on failure only when the app keeps them) and `view` (host progress, or
    `run_lost`).
- Mailsort, Watch, Personal MCP and Tasks run their ledgers on it. Each app keeps its own `OPERATION_TABLE`, its own
  refusal rules and its exported names, so their tests and app.toml comparisons are unchanged.
- Copy baseline: source lines in copies 5,272 → 4,733, tests 3,197 → 3,187.

## Next

- Mail Hero, Storage, Links, Model Router and Recall: use the kit's wire helpers and constants; move each ledger onto
  `OpLedger` where its schema fits (Mail Hero's `ops_runs` has a `day` column and a retry pass after commit; Storage,
  Links, Model Router and Recall keep extra columns).
- Generate each app's `OPERATION_TABLE` from its app.toml `[[operations]]` (tools/service-catalog generated regions).
- Then set `"enforce": true` in `.github/scripts/shared_code_baseline.json`.
