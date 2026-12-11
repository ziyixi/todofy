# Hold backup cleanups and model admission to Lean contracts

Branch: claude/project-thread-d2m1za
Status: in-progress
Updated: 2026-12-11

## Done

- `contracts/backup-retention-v1/`: `BackupRetention.lean` states what any backup cleanup may delete (keep the current
  copy; delete only older ones; keep the newest `keep` complete copies, or for a cleanup that counts days the newest
  copy of each of the newest `keep` days; a pinning cleanup keeps the newest drill-proven copy), proves `silent_safe`
  (a quiet Home means a fresh complete copy and a restore-proven copy exist), why rule 4 exists and that a 7-copy
  bucket drilled every 6 days keeps a proven copy while drills pass; exports 432 scenes with each keep's (`7`, `30`,
  `7d`) `may_delete` lists (`mayDelete_iff_ok` proves the list is the contract). The exporter refuses cases that miss
  any of ten broken cleanups. Built with the shared `lean_contract` macro (from the research clock PR).
- The platform gate (`gate_test`): `facts.py` turns every app.toml `[platform]` block, Storage's
  `BACKUP_ROLLING_RETENTION`, `implementations.json` and `exceptions.toml` into Lean data on every run; `Gate.lean`'s
  rules (`backup.registered`, `backup.checked`, `backup.proven-copy`, `backup.drilled`) must all be waived and every
  waiver still needed (`platform_holds` by `decide`). One waiver left: Model Router's proven copy (below).
- All ten cleanups run every scene in their own app's tests (TypeScript through `tools/backup-contract`, Todofy in
  Python). Fixes the cases found or the rule needed:
  - the shared kit (Home, Personal MCP, Storage) pins the backup its newest passed drill proved (`provenBackup` of the
    drill record, which now keeps `passed_backup`);
  - Model Router drills every 6 days (stale after 7) instead of pinning, because a pinned copy would keep request
    bodies past the owner's fourteen days;
  - Mail Hero's second copy keeps the oldest kept day whole: snapshot names order by day only, so cutting inside a day
    could retire a newer snapshot and keep an older one;
  - Mail Hero's primary rotation keeps 7 distinct days by design, so it is registered as counting days (`by_day`).
- `.github/scripts/test_backup_cleanups.py`: every registered cleanup's source defines its function; every registered
  test reads the cases (itself or through `tools/backup-contract`), looks up its own entry and gets the cases from its
  BUILD file.
- `contracts/model-budget-v1/`: `ModelBudget.lean` states the Router's admission rule (spend below the caller's cap
  and fewer than its in-flight limit running), proves the monthly bound `cap + k × M` for every order of calls, why the
  in-flight limit is needed and the account bound; exports admission cases.

## Remaining

1. A shape lint that every file deleting backup objects is a registered cleanup's source.
2. Step 3: model budget declarations in app.toml (total, each caller's cap, in-flight limit, per-call bound), a
   generated Router caller table, an exported admission function with an in-flight cap whose test reads the cases,
   and a budget gate like the backup one.
3. Register both contracts' checks in the rules registry once the code standards work lands it.

## Merge order

After the research clock PR (it adds `lean_contract` and the toolchain IR this branch uses).

## Evidence

- Locally with the official Lean 4.36.0: both contracts compile with warnings as errors; `check_lean.py` audits 13 and
  7 theorems on Lean's three axioms only; the exporter writes the cases; `gate.py` passes and fails with plain findings
  when a waiver is dropped or left unneeded. The shared kit's contract test catches a copy that keeps one fewer (116
  scenes); Mail Hero's second copy failed 8 scenes with random snapshot ids before the whole-day fix.
- Local Bazel (cloud container): every contract test, the affected apps' unit tests, type checks and lints pass.

## After release

- The shared kit, Model Router, Mailsort, Links, Tasks, Watch, Storage and Mail Hero change only in exports, the
  pinned copy, the drill interval and the second copy's whole-day keep; their next drills and retention runs show it
  (Model Router's next drill comes 6 days after its last pass).
