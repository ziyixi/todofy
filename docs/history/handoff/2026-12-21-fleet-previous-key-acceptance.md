# Fleet and Storage previous key slots after release

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: fleet, storage
Check: owner: verify Fleet host freshness and Storage vps_backup_age after key-slot deploy

## Remaining

1. After the first Fleet and Storage releases with the change, Fleet keeps showing a fresh host (reports still accepted)
   and Storage's `vps_backup_age_hours` and `code_backup_age_hours` keep moving after the next daily runs.
2. Home's drift view lists no missing binding for Fleet's `REPORT_HMAC_KEY_PREVIOUS` or Storage's
   `VPS_BACKUP_KEY_PREVIOUS` and `CODE_BACKUP_KEY_PREVIOUS` (both releases write them, as one space while the GitHub
   secret is unset).

Archive this file once both have been observed.

## Disposition

The outstanding checks moved to `handoff/storage-backup-live-checks.md`. Consolidation does not establish live acceptance.
