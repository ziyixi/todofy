# Declare the trace backup plugin and exercise its shared failure cases

Branch: codex/trace-backup-plugin
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Change and evidence

Traces already uses the backup library. Declare it in the application and Worker build graph and exercise the same four failure cases as the other daily backups. The fixture receives a synthetic trace, waits until its day is archived, then injects failures against the daily backup of that index.

Before closing the fixture day, both runners failed all four new cases because there was no index row to back up. With the archived row, both variants passed all ten cases at 01:15 UTC. The complete application, catalog and handoff checks passed 27/27 at the default time. No production schedule or retention policy changed.

## Merge order and follow-up

Use the ordinary gate and verify normal release checks. No real trace or backup was accessed.
