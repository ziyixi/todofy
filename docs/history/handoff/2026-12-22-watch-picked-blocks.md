# Watch follows one block picked on a picture of the page

Branch: claude/project-thread-qgqu6v
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner approved the scheme on 2026-12-22 after a mockup: open a page inside Watch, see its picture, let a piece of
glass follow the pointer over its blocks, click the one to watch. It replaces the page 添加; the watches that exist stay
as they are. The judging of real and small changes came before, in its own change.

## Done

- `CapturePage` (`watch/worker/src/capture.ts`, `watch/worker/page/`) renders a page in the browser and answers one
  picture of it, the place, kind and source of its blocks, and the few the owner most likely came for.
- A watch's source can be a block (`source.block`): text, number, date or picture. It keeps a fingerprint of what stands
  beside the block and finds it again after a redesign, or fails `BLOCK_LOST`; it never reads another block instead.
- Triggers for a date (changed, earlier, before a day) and for a picture (a share of it changed).
- Plain requests read a block from then on when the page's own HTML shows the same text; else the browser does, every
  six hours at most. The day's browser ledger of 480 seconds is unchanged.
- `/new` is the picker (`watch/web/src/picker/`), for a mouse and a finger, light only. `/new?watch=<id>` picks a watch's
  block again. The form for whole pages, feeds and JSON moved to `/new/whole`.
- A picked block's watch shows its picture and its own short settings; a changed picture is shown before and after.
- Store schema 10: tables `blocks` (in the backup) and `captures` (a 15-minute cache, left out).
- The private tools of Personal MCP answer a block without its fingerprint.

## Evidence

- In Chromium against local synthetic pages: capture, pick, larger and smaller, several blocks at once, saving, picking
  again after a redesign, at 1440 and at phone width.
- With 1,000 blocks on a 10,000-pixel picture: 16.7 ms a frame in the median, 16.8 ms at the 95th percentile.
- Finding a block again on seven synthetic pages is measured in `watch/docs/design.md` §5.

## After release

Looked at on the live site on 2026-12-22, the day of the release:

- Three public pages opened in 3 to 15 seconds. Picking, saving, the first checks and the pictures worked, for a text
  and for a picture.
- One public site answers HTTP 403 to automated reading that names no contact. Watch names none on purpose, and it does
  not go around such a refusal.
- Three texts misled and were changed: a page too slow to open, a page not opened again yet because of Watch's own
  spacing, and a picture set to every hour although it is looked at every six hours at most.
- The owner found the list of watches ugly where it showed a piece of the page as it is. A text, a number and a date are
  now written in the app's own type, and a new watch is named after its page instead of the block's first words.
- Looked at again once that was released: a picked block that is a link was shown with its address after the first check,
  because the saved reading is Markdown. It is now shown as its words alone (`watch/web/src/words.ts`), and a number to
  reach is compared with the number in those words.

Nothing for the owner to do.
