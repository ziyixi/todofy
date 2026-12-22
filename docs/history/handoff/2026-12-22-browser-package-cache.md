# Browser packages from the cache

Branch: claude/browser-package-cache-1797961435
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

A browser group installs Ubuntu packages before its tests, usually in 36 seconds. Some runners read Ubuntu's mirror at
about 70 KB/s: on 2026-12-22 the group with the WebKit test spent 8 of the step's 10 minutes there on `main`, which held
every release behind it, and eight runs earlier that day took 4 to 32 minutes.

## Done

- `main` keeps the packages a browser group downloaded in the Actions cache, one entry for the browsers, the runner
  image, the pinned Playwright and the week. Every later run, the new-account drill's too, installs those files with
  `apt-get install`, which needs no package list and no mirror for local files.
- Without an entry, or when apt refuses it, the step downloads as before. apt refuses a set with a package missing or cut
  short as a whole and installs none of it (tried on Ubuntu 24.04 with the package lists removed).
- The log says which: `BROWSER_PACKAGES installed=N`, `refused=N` or `downloaded=N`.

The private checks and the website's release install Chromium's packages alone and still ask the mirror.
