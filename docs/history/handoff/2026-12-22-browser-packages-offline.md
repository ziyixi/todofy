# Kept browser packages install without the mirror

Branch: claude/browser-packages-offline-179797152030993
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

The jobs that install [the kept browser packages](2026-12-22-browser-packages-everywhere.md) logged
`BROWSER_PACKAGES installed=22` and still downloaded 21 of the 23 MB, or 109 of 222 MB with WebKit. apt takes a package
that one of its sources lists from the mirror, even when its file is on the command line; only the packages that the
runner image's lists did not know came from the files. One job on a slow mirror waited three and a half minutes for them.

## Done

`install_dependencies.py --kept` runs apt without any package source, so it can only use the files. With six font
packages on Ubuntu 24.04, apt fetched all 8,939 kB from the mirror before and 0 B now; a set without a needed package is
still refused, and the step then downloads as before.

## Check after the merge

The step "Prepare the isolated browser environment" logs `Need to get 0 B` before `BROWSER_PACKAGES installed=N`.
