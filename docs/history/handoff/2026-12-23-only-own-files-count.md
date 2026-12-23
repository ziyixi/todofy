# Only the app's own files count as missing

Branch: claude/project-thread-21w4lz
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

A fault of [the record before](2026-12-22-no-blank-page-in-a-release.md), seen live on 2026-12-23 half an hour after its
release. Cloudflare writes its statistics script (`type="module"`, of `static.cloudflareinsights.com`) into every page
that comes from the network, and the apps' `script-src 'self'` refuses it. `packages/offline-shell/src/again.ts` took
that error for a file of the app that did not come: the page was whole, but said 「有文件没有取到」 and loaded itself
again after three seconds. With a service worker that happened at the first open after a release or a login; without one
at every open, and a link stayed at the bottom.

Now only a script or stylesheet of the page's own origin counts. Tried in Chromium with such a page: the script before
this change loads it twice, the new one once; a missing file of the app is still tried again once.

Check after the release: open an app with `?login=1` in its address. The page stays, with no line at its bottom, and
`performance.getEntriesByType('navigation')[0].type` is `navigate` after five seconds.
