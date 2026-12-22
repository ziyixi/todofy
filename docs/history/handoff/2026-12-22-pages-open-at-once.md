# Owner pages that open at once

Branch: claude/project-thread-21w4lz
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

The owner said on 2026-12-22 that every page takes seconds to load. Measured signed in, on the live pages, the time to
real content was 0.7–2.4 s for each open, first or repeated, and it went one step after another: the login of the app
(about 1.6 s, once a day per app), the connection, the page from a cold Worker (300–1000 ms), the scripts after a
release, and then the page's own requests (250–1000 ms).

- **Pages open from the device.** `packages/offline-shell` has a second way of use, `waits: false`: the page and its
  files are kept by a service worker, and a visit starts without the network. Fourteen apps use it; Books and Piano keep
  the first way, which waits before it takes a new version ([README](../../../packages/offline-shell/README.md)).
- **Pages of states, counts and public text show their last answers first:** Home, Fleet, model usage, Storage, the
  Newsletter console. `keeping` wraps the transport: a read that the app names in `only` is answered with what the page
  showed last and asked again behind it, and the page changes only when the new answer differs. A read that is not named
  is never kept. A mutation drops what is kept, and a failed read does not leave it standing as if it were current.
- **Mail, money, tasks, browsing, private links and watched pages keep no answer** (`askingAlways`), only the page and
  its files. A kept answer shows before the service has checked the login, so after a sign-out elsewhere, or on a
  borrowed computer, somebody else could see it for a moment.
- **Login stays as it was.** Every read still passes Access and the Worker's own check. What is kept is in this
  browser's cache of this one site, for a week at most and never past the next release, and is deleted as soon as the
  service refuses a read.
- **A new release arrives by itself.** The page looks for one when it opens and loads it if it was not touched, else at
  the next open. A login that ran out would hide the release from a page without reads, so the look finds that too. A
  rollback to a release from before the worker reaches the devices as well: the page then takes the worker away.
- **The first open is less serial.** A Worker asks Home for the switcher's rows while the page is read, not after.

## Decided

- The certificates of Access are not shared between apps through the edge cache: a shared, writable anchor of trust would
  loosen the login for about 290 ms on a cold isolate.
- Sessions of Access keep their length. A longer one would remove the daily 1.6 s per app and is the owner's to choose.

- What may be kept is a list of what is allowed, not of what is not. A review before the merge found that a list of
  exceptions had missed answers that also hold mail and tasks.

## Evidence

- A simulated phone (4G, a four times slower processor) opening each app again: the first paint went from 1.1–1.4 s to
  0.25–0.65 s. Real content went from 1.2–2.6 s to 0.3–1.15 s where the last answers show first, and to 0.9–1.35 s where
  only the page is kept. The very first open stays as it was.
- In Chromium with a live service worker: changed content replaces kept content without a blank moment, an expired
  login opens the login and comes back, and a new release ends on its own script.
- Unit tests of the package, the `ui_check` of each page, and the browser tests of Tasks.

## After release

Measure again on the live pages, the same way.
