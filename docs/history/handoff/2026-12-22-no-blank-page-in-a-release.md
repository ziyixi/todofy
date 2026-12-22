# No blank page in a release, and a faster inbox

Branch: claude/project-thread-21w4lz
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

What the work on pages that open at once ([record](2026-12-22-pages-open-at-once.md)) left to do.

- **A file that a release no longer has.** In the seconds of a release a page met the machine that still had the other
  version: the Worker answered the missing script with the page (HTML, 200), and the tab stayed blank until somebody
  loaded it again. `shellAssets` (`packages/ui-shell/src/inject.ts`) now answers a missing file under `assets/` with
  404. Every page that is built with `packages/offline-shell` runs `src/again.ts` first: when the page's script or
  styles do not come, it says so and loads the page again after three seconds, once; then it leaves a link. Tried in
  Chromium with a real build: a script or stylesheet missing once, missing for good, and answered with the page. In the
  last case Chromium reports no error for a stylesheet, so the 404 is needed for it.
- **The inbox** read its list and only then the notes of Mailsort and Todofy, which take longer than the list.
  `AnnotateMessagePage`, a new method, takes the list's own `filter`, `page_size` and `page_token`, and the page asks for
  both at once.
- **A login that ran out** was not renewed by a page that opened out of sight (a tab in the background, a window
  behind another): it said that it could not reach its service until somebody looked at it. A page that was only just
  opened renews it now; one that has long been open still waits. All owner apps share this code.
- **Storage's `backup-objects` runtime test** failed at random, since a second retirement is answered `BUSY` while the
  first still moves its files. The test asks again until it is done, as the callers do.
- Moves the private gitlink to the same work on the private pages.

## Measured before (2026-12-22, signed in, ms)

| Read of the inbox | A list of 100 | The notes of the 100 |
| --- | --- | --- |
| Warm | 65–150 | 261–315 |
| First after a pause | 310 | 682 |

Mailsort's part of the notes takes 15–30 ms, Todofy's 130–190 ms, and each D1 read of Mail Hero about 70 ms.

## After the release

- Signed in: the inbox shows its letters once, in the time of the slower read and not of both, and a made-up file under
  `/assets/` answers 404 in every owner app.
