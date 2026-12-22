# VPS delivery

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: platform, vps
Check: owner: confirm the first Newsletter delivery after a release that stopped a running step

## Runtime

- After a release that met Newsletter at work, check that the old Pod finished its step before it stopped, that the new
  one accepts work and that no closing activity is left outside runs. Confirm the next scheduled Newsletter delivery
  separately.
- Keep private-side continuity checks and policy work in the private repository.

## The first release of the Go program

- Deploy records the platform's release: the running Pod's own answer named the commit.
- Fleet gets an observation every five minutes, with the host's units, disks, workloads and scheduled jobs; Home shows
  neither `ops_channel_invalid` nor a stale server.
- The next daily backup (11:20 UTC) ends with `done`: Storage's `vps_backup_age_hours` starts again from 0, and its second
  copy follows. The next monthly drill restores a backup of the Go program.
- One operation started from Home, `newsletter_notion_reconcile`, comes back with Newsletter's counts.
