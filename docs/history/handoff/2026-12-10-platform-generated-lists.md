# Storage's copy allowlist and the switcher rows follow the platform declarations

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `tools/service-catalog/catalog.py` generates two more regions: `second-copy-callers` in `storage/wrangler.toml`
  (each declared second copy's `BackupObjects` props, the private pairs kept as the file holds them) and `switcher` in
  `packages/ui-shell/src/apps.ts` (group and the new `[platform.switcher] order`, with the page entry's name, icon,
  accent, host and path). Both regenerate byte for byte; `catalog.py --check` and the catalog test cover them.
- The twelve switcher apps declare their `order`; two apps in one group place fail the catalog.
- `.github/scripts/test_wrangler_configs.py` no longer lists the copying apps by hand; the declarations own that.
- docs/service-catalog.md: the switcher `order`, the two generated regions.

## Evidence

Locally: deleting a switcher row and a Storage pair, then `python3 tools/service-catalog/catalog.py`, restores both
files byte for byte; `catalog.py --check`, `completeness.py` (0 findings), the catalog, completeness and inventory tests
and the `.github/scripts` tests that read these files pass.

## After release

The app.toml and apps.ts edits re-release the apps that ship them, with unchanged behaviour: each switcher app's
app.toml gains one `order` line, and apps.ts and storage/wrangler.toml only comment lines around unchanged bytes.
