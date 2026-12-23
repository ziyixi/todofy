# Backup retention v1

What a backup cleanup may delete. Every application that keeps its own backups deletes old copies after each new one
completes; the places in [implementations.json](implementations.json) do that, in two languages and several layouts. The rules, what they guarantee and why each one exists live in one Lean file,
[BackupRetention.lean](BackupRetention.lean). Nothing is generated from Lean: every cleanup stays hand-written and runs
the cases Lean exports.

## Rules

After the copy `current` completes, a cleanup that keeps `keep` copies deletes a list of copies that:

1. never contains `current`;
2. contains only copies that exist and are older than `current`;
3. never contains one of the newest `keep` complete copies (all of them, when there are fewer); a cleanup that counts
   days (`by_day`, Mail Hero) instead never contains the newest complete copy of one of the newest `keep` days;
4. for a cleanup that pins, never contains the newest copy a restore drill proved.

`silent_safe` proves what the rules buy: when an application reports its last backup and its last passed drill
truthfully and its cleanup keeps rules 1 and 4, a quiet Home (no `backup_stale`, no `restore_drill_stale`) means a
fresh complete copy and a copy known to restore both exist. `keep30_loses_proven_when_drill_fails` and
`keep7_loses_proven_by_day8` prove why rule 4 exists: a cleanup that only counts copies deletes the drill-proven copy
after `keep` days, so the first failed drill after that leaves no copy known to restore. The shared kit pins that copy;
Model Router may not (a pinned copy would keep request bodies past the owner's fourteen days), so it drills every six
days, and `keep7_drill6_keeps_proven` proves a seven-copy bucket drilled that often keeps a proven copy while drills
pass.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `BackupRetention.lean`), the keeps in
use (`7`, `30` and `7d`, seven days) and 432 scenes: histories of 0 to 40 days around the keeps, with failed jobs in
seven patterns, days with a second job and a drill-proven copy of several ages. Each scene lists its copies as `[id,
day, seq, complete, proven]` (the current copy first; a larger id is newer), `proven` (the copy a drill record names)
and, for each keep, `may_delete` (rules 1 to 3) and `may_delete_pinned` (all four). A cleanup's test builds the scene
in its own storage layout, runs its cleanup and checks that every copy it deleted is on the list;
[tools/backup-contract](../../tools/backup-contract/README.md) does the reading, the judging and the shared
`backups/<job start>/` layout for the TypeScript tests. `mayDelete_iff_ok` proves that check is the contract, word for
word.

Before writing the cases the exporter checks they have teeth: a reference cleanup keeps every scene, and cleanups
that delete the current copy, count incomplete copies, keep one fewer, keep the oldest, delete a copy that is not
there or ignore the proven copy each fail at least one; for `7d`, cleanups that keep one day fewer or count copies
instead of days fail too.

## Registry and gate

[implementations.json](implementations.json) lists every cleanup: where it deletes (`bucket` or the second `copy`),
the applications it serves, its `keep`, whether it pins the drill-proven copy and the test that runs the cases. Each
test also checks its entry against its code, and `.github/scripts/test_backup_cleanups.py` checks every entry's
source and test files. That test also finds every TypeScript, JavaScript or Python file that deletes from a backup
bucket by its shape (a delete through a bucket-like receiver in an app that declares `[platform.backup]`, in a file
naming that binding or named for backups, and shared packages about backups): each must be a cleanup's source, an
`executors` entry (it deletes only what a registered cleanup chose) or an `other_deleters` entry with a reason, so a
new deletion path cannot skip the contract.

Every cleanup runs the cases today; the one waiver left is Model Router's proven copy (above).

`gate_test` proves, on every check, that the platform as declared meets the guarantee's premises. `facts.py` reads
every app.toml `[platform]` block, Storage's `BACKUP_ROLLING_RETENTION` and the registry into Lean data, and
[Gate.lean](Gate.lean)'s rules find:

- `backup.registered`: an application whose bucket or rolling second copy loses old copies with no registered
  cleanup;
- `backup.checked`: a registered cleanup whose test does not run the cases yet;
- `backup.proven-copy`: an application drilled from copies that a registered cleanup rotates out without pinning the
  drill-proven copy (a never-deleted second copy elsewhere does not excuse it);
- `backup.drilled`: a stateful application without a restore drill.

`platform_holds` (by `decide`) proves every finding is waived in [exceptions.toml](exceptions.toml) and every waiver is
still needed, so the list only shrinks: a fix deletes its waiver in the same change. A new application, a changed
declaration or a new cleanup is checked the moment it lands; the facts are generated, never written by hand.

`bazel test //contracts/backup-retention-v1:check` runs the proofs (`contract_proofs`: warnings as errors, no declared
axioms, every theorem on `propext`, `Quot.sound` and `Classical.choice` only) and the gate.
Each application's cleanup test runs in that application's own `check`. The toolchain runs on Linux and macOS, x86-64
and arm64 (`@lean_toolchain`); these targets are skipped on other hosts.

## Versioning

Changing a rule is a new contract version (`backup-retention-v2`), with its own cases, while cleanups move over.
Adding a keep, a scene or a cleanup is not a rule change.
