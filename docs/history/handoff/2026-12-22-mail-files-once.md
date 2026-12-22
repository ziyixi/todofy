# Mail Hero's bucket backup keeps each mail file once

Branch: claude/project-thread-lgfysl
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Every daily snapshot wrote every mail file again, about ten whole sets kept at a time, so the backup bucket grew ten
times as fast as the mail. Its Dropbox copy already keeps each file once.

## Done

- `mail-hero/worker/src/native-backup-content.ts`: the mail files' bytes are at `content/<their SHA-256>.bin`, once,
  whatever number of snapshots and files name them. A snapshot reads each mail file, reads the stored bytes back whole,
  and writes only what is missing or damaged; R2 itself refuses bytes that do not match the name.
- `native-backup-format.ts`: such a file is marked `shared: true` in the manifest, whose format and other fields are
  unchanged. A file without the mark is under its snapshot's own prefix, as before.
- `native-backup-artifacts.ts` (`cleanContent`): after the rotation, the bytes no kept snapshot's manifest names are
  deleted. One manifest that cannot be read whole stops the deletion.
- The backup API lists a snapshot's shared files after its own ones, and the restore tool downloads both into the same
  local layout, so a restore is unchanged. The second copy reads the shared bytes and writes the same paths as before.
- The layout is in [the backup manual](../../../mail-hero/docs/native-backup.md).

## Existing snapshots

They are not rewritten, moved or deleted. They stay readable, restorable and copied, and leave by the usual rotation
(seven days, four weeks), so the bucket shrinks over about four weeks.

## Evidence

- `//mail-hero/worker/test:native-backup-content-runtime_test`, in workerd with synthetic mail: the restore tool downloads
  each snapshot through the real backup API and restores it, and every file is compared byte for byte. That covers the
  first snapshot of this layout, one that wrote no mail file at all, one after the cleanup, and one in the layout of the
  release before, which is also unchanged object by object.
- The same test damages and removes stored bytes (the next snapshot writes them again), fails a run on a mail file (no
  snapshot is recorded, and the next one uses what it wrote) and makes one verified snapshot unreadable (nothing is
  deleted).
- A first snapshot, whose bytes are all new, makes five R2 calls a file instead of four: 1,000 files took 17 Alarm
  invocations, far inside the 30-minute lease. A file the bucket holds takes two.

## After release

- The first real snapshot of this layout and its second copy: `handoff/storage-write-queue-nights.md`.
- Going back to an earlier release keeps every snapshot, but it could neither download nor copy the ones made with this
  layout until the next forward release.
- No migration, setting or secret changes.
