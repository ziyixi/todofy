# Watch tells what a page says from how it says it

Branch: claude/project-thread-qgqu6v
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner asked on 2026-12-22 for a way to tell a real change of a page from the small ones that need no attention, and
approved the scheme the same day. This branch puts it under the text watches that exist. Picking a block on a picture
of the page (a new `/new`) follows in its own changes, on the same code.

## Done

- A page watched for any change or for new items is judged by what its lines say (`worker/src/sense.ts`,
  `real-change.ts`): punctuation, case, spacing, line breaks, order and the way a date or a number is written do not
  count; a number, a date, a unit or a word does; what cannot be told is reported.
- When a page differs it is read again a minute later, once (`watches.reread`), and only what both reads show and no
  read since the last report did is told (`reads.ts`, `evaluate-reads.ts`, `judged-check.ts`). What keeps changing by
  itself is kept once with a count. A page that interrupts for a third time within a day waits for the daily digest.
- Small changes keep their reason: `SELF_CHANGING`, `WORDING_ONLY`, `FORMAT_ONLY`.
- Store schema 9. The notified text of every existing watch stays; its next check reads the page in full once, and a
  text written in the older form is compared as far as it reaches, or stored again without a report.
- Seven faults of the same code found by a review are fixed, each with its test: a second identical event (a restock at
  the same price) was not told; items keyed by a UUID or a hash all looked alike; text past 2,000 characters of one
  value was not compared; a page that only carries a bot-protection script was read as a challenge; a very long list
  told its tail as new; editing the interval put off a waiting confirmation; two patterns were slow on hostile text.

## Evidence

Measured with this code on captures of 31 public sites, with edits made to their blocks: 1,252 of 1,271 real ones told,
12 of 1,629 meaningless ones (842 with the rules before). `watch/worker/test/real-change.test.ts` holds one example of each kind.

## Later

The judging itself (`normalize.ts`, `sense.ts`, `real-change.ts`) is pure and imports nothing of Watch's store,
configuration or page: other applications are to use it as a shared part. It moves to `packages/` with its second user.

## After release

The first checks after the release read every page once more in full. Nothing to do by hand.
