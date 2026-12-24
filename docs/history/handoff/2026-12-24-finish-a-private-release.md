# One way to finish a private release, and one rule for declared stores

Branch: claude/project-thread-6e3a5p
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## Changes

- Private operations no longer offers `finish-worker`. To complete a release that stopped half way, run `release`
  again: the same commit builds the same images, and the receipt names every application. The removed operation left a
  receipt that made each reconcile fail until the next release.
- `completeness.py --private` asks every private application for each of its stores, not only once it has declared one.
  `[platform.vps] volumes` and `[platform.switcher] group` are gone from the manifest; the first is the `volume:` rows
  of `[[platform.data]]`, the second the app's `domain`.
- Moves the `private` pin to the same change's private half.

## Evidence

`//tools/service-catalog:check`, `//.github/scripts:check` and `completeness.py --private` pass with the new pin.
