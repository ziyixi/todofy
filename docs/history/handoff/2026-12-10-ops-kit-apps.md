# Shared ops run ledger in every app

Branch: claude/project-thread-b2kqyz
Status: merged
Archived: 2026-12-10

## Done

- Mail Hero, Storage, Links, Model Router and Recall take the shared pieces from `packages/ops-kit` (merged with the
  first four apps): strict input parsing, catalog codes, `opsError`/`opsCall`, `inputKey`, `utcDay`, the codec-written
  answer, retention and bounds (Recall keeps its own 100-run bounds), `backupNowRefusal`'s order, `pauseRefusal`,
  `untilEffect` and Recall's `activePause`.
- Their ledger tables and passes stay their own: Mail Hero's `ops_runs` (a `day` column, the D1 read before the
  transaction and the retry pass after commit), Storage's `ref`, Links' and Model Router's `job`, Recall's `phase` and
  `passes`. Same tables, same answers.
- Copy baseline: source lines in copies 4,733 → 4,386 on this branch's base; re-recorded on the current main at
  4,499 source and 3,205 test lines (after the token-hash fix below) (configs copied between Fleet and the Newsletter console, and backup code in
  Storage and Tasks, rose with other branches' merges; the backup kit, step 7, removes most of them).

- Each TypeScript ledger's `OPERATION_TABLE` rows are generated from the app's `run_op` operations in app.toml
  (`tools/service-catalog/catalog.py`, region `operation-table`, found by its marker; one per app, `--check` refuses it
  stale). The three inline row comments moved next to their declarations in app.toml. Todofy's Python table stays
  hand-kept with its test.
- The copy ratchet is enforced (`"enforce": true`): an app whose copied lines rise more than 20 lines (`SLACK`) above
  its baseline fails the audit, so an edit inside an already copied stretch does not block another branch.
- The ratchet's token numbers are a CRC-32 of the token text instead of the order tokens were first seen in, so which
  windows are sampled no longer depends on which other files exist or their order: before, adding one file moved
  unrelated apps' counts by up to 40 lines (the audit's staged checkout and a working tree with new files disagreed).

## Next

- Step 3 of the shared-components plan (edge-auth presets and a shared Worker front door) is carried by the next
  branch's own handoff.
