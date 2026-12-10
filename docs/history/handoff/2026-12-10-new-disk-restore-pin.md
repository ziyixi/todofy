# Pin the private restore of a new disk and pass the vault copy to it

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Why

- Moving to a new server must restore from code. A private service's first release on a new disk made a new data
  repository key, which leaves every off-site snapshot unreadable, and nothing restored the data.

## Done

- Pins the private change: a missing key comes from the owner's vault copy, a new one is made only when no off-site
  snapshot is recorded, and each release runs a restore job (a no-op unless the disk is new) before its snapshot.
- `private-release.yml` declares the optional secret `PRIVATE_RECOVERY_SECRETS` (JSON) and hands it to the pinned
  entry point, which keeps it for the one operation that reads it; `private-ops.yml` passes it. CI's and the lane's
  release callers pass only the required secrets (the lane test now checks the required set).
- `private_diagnostics.py`: steps `repo_key` and `restore`, job codes `restore_pending` and `workspace_diverged`.

## After release

- The next release of that service shows `STEP,RESTORE,OK` before `STEP,SNAPSHOT,OK`.
- The vault tool (rebuild work) sets `PRIVATE_RECOVERY_SECRETS` from the owner's vault, stdin only.
