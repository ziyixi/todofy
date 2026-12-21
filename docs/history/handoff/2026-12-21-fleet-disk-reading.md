# Report the server's real disk use and complete the ops code table

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

- The observer's `disk_used_percent` read the observer's own volume. On ZFS that is a dataset of its own with a few
  kilobytes in it, so Home's "磁盘使用率" always said 0%. It is now the fuller of the root and K3s filesystems, by the
  same share as `disk_high`, and stays unknown when neither can be read.
- `disk_high` was never affected: it also reads each filesystem of the node metrics.
- The signal table of `contracts/ops-v1/README.md` names every code that Storage, Newsletter, the Codex gateway and the
  three apps with their own restore drill register.

## Remaining

- Home's Chinese labels for Mailsort's `openai_*` and `google_*` codes, their registration, and a test that keeps the
  table complete follow in a separate change, after #927 and #948.

## Merge order

None.

## Evidence

- `//platform/tests/observer:all` covers the fuller filesystem, an unreadable one and the ignored observer volume.

## After release

- Fleet's status counter `disk_used_percent` is above 0 on the first report after the platform release.
