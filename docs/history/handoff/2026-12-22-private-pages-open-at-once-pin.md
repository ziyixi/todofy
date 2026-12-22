# Pin the private pages that open at once

Branch: claude/project-thread-21w4lz
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

- Moves the private gitlink to the same change for the private pages: they open from the device through
  `packages/offline-shell` (`waits: false`). What each keeps, the tests and the look after the release are in the
  private repository's own handoff. The same pin brings one rule of the operations policy and takes
  back one setting of a private job.
- What the last review of the public pages found, all in Storage or while a service is failing: an open window kept the
  old state until it was closed, the page took no clicks while it read again after that, and one read that failed at
  once took away what the slower ones still showed. `redraw` no longer waits for a window without typed words nor holds
  the picture, a failure waits for the other reads, and Storage keeps its overview only. The review's own reproductions
  in Chromium no longer show any of the three.
- `packages/offline-shell/README.md` says that a name given to a key or a plan may be in a kept list, and a note may not.

After the merge: the private release, then one signed-in look at each private page and at Storage with a window open.
