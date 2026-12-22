# Bug sweep: backups, Home, Newsletter, Recall, website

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

- **A new account**: an application that finds Storage without its Dropbox connection asks again every hour instead of
  giving up, and calls refused on the new account no longer block Storage's own restore (`docs/rebuild.md` has the order).
- **Newsletter**: a researched material found again keeps its research in the notes copy; topics kept for follow-up are no
  longer pushed out by old briefs; candidates of a failed selection are offered again; one date after the issue day no
  longer voids a direction. Todofy stores its digest at 12:45 UTC, before the 06:00 Pacific run in both halves of the year.
- **Codex gateway, Model Router, `py-jobkit`**: a dropped call stops its Codex process; buffered usage reaches D1 without a
  later call, and an estimate follows a batch settled elsewhere; an answer cut short counts as none and is retried.
- **Recall, Links**: long IDs in addresses are kept; fields inside frames count when a page is judged; a page without a title
  stores none; a backlog uploads every minute. A refused change of a link shows its current state.
- **Website**: pictures are published as pixels, colour profile and orientation only; sizes follow the orientation; public
  storage links and UUIDs in an article pass; list numbers and line breaks follow Notion.
- **Personal MCP**: the link tools take any number of relations, and say when the input is at fault.

## Not done

- A Home operation whose opposite was run by hand (a category switched off, then on again) still shows as in effect in the
  brief. It needs an "undone" mark in the ops contract.
- A day without a brief run: the next maintenance report does not cover it by itself; the tool's text now says from when
  to read.

## After the merge

- Mail Hero: if its daily snapshot had already stopped (`manual_required`), ask for one backup by hand, then check that the
  next daily one completes and that the journal shrinks.
- Newsletter: about 2,000 notes copies are sent once more; the day after the release the digest is computed at 13:30 UTC once
  more, then at 12:45.
- Website: an address of a picture published before this release answers 404; if it still answers, purge `/media/*`.
- Recall: the extension fixes work once the new extension release is installed on each device.
- Storage: the next daily plan of each namespace runs without an error and removes empty backup folders.
