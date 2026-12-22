# Bug sweep: backups, mail, Home

Branch: claude/project-thread-4vltdq
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

First part of a read of both repositories for bugs. Each finding was read again by a second reader, reproduced with a test
that failed before the fix, and fixed at its cause.

## Done

- **Mail Hero backups**: deletion records older than 60 days move into an archive after a completed snapshot, so the
  journal no longer grows until every snapshot fails; a restore reads the journal and then the archive. A cancelled
  delivery that never had a payload no longer stops the snapshot, and neither does a write lease that its request left
  behind. The second copy's retention lists over as many steps as it needs.
- **KV store**: an interrupted restore starts over instead of being served without its deltas; the changelog numbers new
  writes after the restored ones; a manifest that could not be read stops that day's cleanup instead of counting as broken.
- **VPS backup, Storage, code backup**: rows split only at line feeds on restore; `restore_trash` pauses the namespace's
  cleanup until the owner switches it on; emptied backup folders are removed; a drill cut off by a release drops the rows
  of the step it repeats; a failed bundle upload keeps the previous complete run usable.
- **Home**: a private workflow counts as overdue only when a newer receipt says so; extending a shed that fails puts the
  earlier one back; a critical condition that returns, or that a shelved item grows into, is reported again; a fix report is
  accepted when only the signal's numbers moved; 发布 refuses while a restore runs; plan switches answer every time.
- **Mailsort, Todofy, Personal MCP**: one failed letter no longer holds back the others; an empty text part falls back to
  the HTML one; long letters show their real summary; private actions refuse mixed instructions instead of dropping
  half; watch events are read to the end; mail times compare as instants.

## Not done

- A Home operation whose opposite was run by hand (a category switched off, then on again) still shows as in effect in the
  brief. It needs an "undone" mark in the ops contract.
- A day without a brief run: the next maintenance report does not cover it by itself; the tool's text now says from when
  to read.

## After the merge

- Mail Hero: if its daily snapshot had already stopped (`manual_required`), ask for one backup by hand, then check that the
  next daily one completes and that the journal shrinks.
- Storage: the next daily plan of each namespace runs without an error and removes empty backup folders.
