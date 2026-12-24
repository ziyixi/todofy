# A page stays as it is and where it is while it opens

Branch: claude/project-thread-0fu73f
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

The owner saw pages flash a moment after they opened and jump back to their top. The causes were in
`packages/offline-shell`, and each was seen in Chromium with the builds of main:

- After a release, a page that the owner only looked at loaded itself again (0.7 to 0.9 s after it opened).
- A login that ran out cost the scroll position and showed the page from nothing.
- One read that failed once emptied the whole page (`resetQueries`): it became as short as the window, and stayed at its top.
- 存储 drew its charts anew at every open, a frame after the rest: the page was short for that frame and jumped up.
- A page opened out of sight within a minute of the last way to the login stayed at 正在连接: it may not go there twice in
  a minute, and TanStack Query does not try again in a window that nobody sees.

## Done

- `packages/offline-shell`: no reload after a release; the way to the login takes the kept answers and the place along
  (`src/trip.ts`); a failed read is asked for once more after a second, and then only its own query loses its data; a page
  out of sight goes to the login a minute later by itself. The new worker tells pages of releases before this one that they
  are current, so that none of them loads itself one last time. Kept answers are in a cache for each build (`src/kept.ts`),
  named by the page's own script only: Cloudflare adds one of another site to a page from the network.
- `packages/ui-charts`: `holdHeight`, used by the detail window as before and by 存储 when it draws itself anew.
- 书架 and 练琴 go to the login with `goToLogin()`. 任务 asks for a reload only once a page has been open for an hour, or its
  routes are gone.
- `open_check()` (`tools/ui-check/open.spec.mjs`) in Chromium, for Home and 存储. On the code of main it fails for both.
- `//tools/rebuild-drill:drill` failed at some times of the day since Storage writes a day's totals before its backup: they
  are gone on the new account only when the old one lived into the day after that backup. The drill now judges by that;
  it passed as if started at 01:00 and at 18:00 UTC.

## Merge order

One PR, no private change needed. The private pages use the package too: the private lane releases them after the merge.

## After merge

Open Home, Fleet, 存储 and News in a browser that had them open before: no page loads itself again within 5 seconds, and a
page scrolled down stays there.
