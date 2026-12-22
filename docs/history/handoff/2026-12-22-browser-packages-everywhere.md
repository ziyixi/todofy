# The private checks install the kept browser packages too

Branch: claude/browser-packages-everywhere-1797965561
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

[The package cache](2026-12-22-browser-package-cache.md) served the public browser groups and the drill. The private
checks still asked Ubuntu's mirror: of 90 jobs the median took 23 seconds, of which 10 were Bazel's analysis of the
Playwright CLI and 6 the mirror, and two jobs took more than two and a half minutes. The cache was also hard to fill:
its key named the week and the runner image, and `main` seldom has a browser group to run.

## Done

- One composite action, `.github/actions/browser-packages`, restores and installs the packages for CI's browser groups, the
  new-account drill and the private checks. It never saves; ci.yml and the drill do, on `main`. Every drill has browser
  groups, so the cache fills soon after a change of the runner image or of Playwright.
- A set kept on another runner image is used too. The set lists the libraries Playwright asked for, and it counts as
  installed only when each of them is there afterwards. Otherwise the step downloads as before.
- Installing a kept set starts no Bazel.

The website release keeps asking the mirror. It holds production secrets, and such a job restores no shared cache that a
test could have written. Its 39 last runs took 27 seconds at the median and 44 at most.

## Check after the merge

The first browser group on `main`, usually the drill's, logs `BROWSER_PACKAGES downloaded=N` and saves; later jobs log `installed=N`.
