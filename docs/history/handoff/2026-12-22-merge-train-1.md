# Merge train 1: twelve finished changes in one branch

Branch: claude/train-1-1797919441
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Twelve changes that touched the same files were combined in one branch, so that their conflicts were solved once and one CI
round covered them together. Each part keeps its own archived note, which says what it does and what to check live:

| Part | Note |
| --- | --- |
| CI audits, waiting runs, Home's first tick (#981) | [weekly findings](2026-12-22-weekly-ci-findings.md), [waiting runs](2026-12-22-crowded-count.md) |
| Settings checked and published on their own (#969) | [settings lane](2026-12-22-settings-lane.md), [Home's settings](2026-12-21-home-settings.md) |
| Fixes from the read of the whole repository (#970) | [backups and Home](2026-12-22-bug-sweep-backups-home.md), [release tools](2026-12-22-bug-sweep-release-tools.md), [Tasks](2026-12-22-bug-sweep-tasks.md) |
| Requests that shared a promise, public names (#973) | [promises and names](2026-12-22-promises-and-public-names.md) |
| Why a daily run stopped (#979) | [daily run](2026-12-22-daily-run-cause.md), [kept readings](2026-12-22-usage-kept-readings.md) |
| The money flow app (#982) | [ledger](2026-12-22-money-ledger.md) |
| The assistant's schedules and agreements in Home (#995) | [records pages](2026-12-22-assistant-records-pages.md) |
| An assistant that can be exchanged (#998) | [assistant switch](2026-12-22-assistant-switch.md) |
| Five groups of applications | [domains](2026-12-22-app-domains.md) |
| Dropbox writes in a queue, data stores declared | [write queue](2026-12-22-storage-write-queue.md), [data stores](2026-12-22-data-stores.md) |
| The VPS takes its releases from Flux (#1003) | [what is left](../../../handoff/flux-vps-releases.md) |
| One private application held until the morning | [hold](2026-12-22-hold-until-morning.md) |

## Solved between the parts

- The money app has its domain, its feed among the shared interfaces and its two data stores; Home's settings database is
  among the data stores too.
- The release jobs of the money app wait for others as the fixed ones do (`== 'false'`).
- Storage starts an application's own cleanup only where the owner's restore has not paused it.
- Home's reads of the release ledger, the history's included, are refused while a restore is unfinished.

## Merge order

The private pull request that this branch pins first, then this one, with `Release-All: true` in the squash message,
because the shared Worker release steps changed on paths that the canary does not take.
