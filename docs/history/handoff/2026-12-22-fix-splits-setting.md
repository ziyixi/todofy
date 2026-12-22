# The private apps' split directories leave Home's private registration

Branch: claude/project-thread-qd3ply
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `fix_splits`, the paths a code change may name in a private app's directory that the ops policy guards in part, is a
  setting of its own: `tools/service-catalog/fix_splits.py` writes it whole from the pinned private commit, the
  [Settings](../../ci-cd.md#settings) workflow puts it into Home's D1 beside the ops policy, and Home keeps the last one
  it accepted (`dashboard/worker/src/fix-splits.ts`, `settings.ts`). It grows with the private tree, which the
  registration's fixed bound does not.
- Nothing is cut to fit any more. The generator kept at most 384 paths in all, so the directories last by name would
  have lost theirs first; now the table is whole up to 256 KiB and is refused over it. Home answers with at most 256
  paths a scope, as its interface says, and marks a longer list `truncated`.
- A registration over its 32 KiB is refused with a code of its own, `PRIVATE_CATALOG_TOO_LARGE`, in the pull request
  that pins the private commit and in the Home release.

## Remaining

- Home's warning before the bound is reached. It follows in a pull request of its own, once `main` pins the private
  rule for its code.

## Merge order

- This one moves no pin: the `Private order` run checks a pin with the scripts of the merge base, and those of before
  this change do not take the new table.

## Evidence

- The table written from the pinned commit equals the one the registration carried, directory by directory.
- Home's Worker, deploy and web suites, the catalogue tools and the workflow audit pass locally.

## After the release

- The Settings run on `main` says `SETTINGS_PUSH fix_splits written`, Home has no `setting_refused` item, and an item of
  a private entry names paths again.
