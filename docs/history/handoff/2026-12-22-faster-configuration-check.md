# Home compares the live configuration soon after a release

Branch: claude/project-thread-tw6fjk
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

Home compares the live Cloudflare account with the configuration in the code. After a day with many releases it listed
eleven differences for hours, and none was real. Three causes:

- One step of the comparison ran at each half-hour tick, so a whole comparison took about three hours.
- A release of Home that changed the desired state began the comparison again from its start, and the old result stayed
  in the reminders until the new one ended.
- An application released a little after Home was compared too early, and the next comparison was a day later.

## Done

- The tick makes the first step and HomeState's Alarm the others, about a second apart. Each step keeps its bound of
  twelve read-only calls and is an invocation of its own, so the tick's budget does not change.
- The stored check names the desired state its result was compared with. A result of an older one is neither reported nor
  taken as recovered while the new comparison runs, and the page says 「正在重新比对」. When that comparison fails, the older
  differences are reported again.
- While differences stand, every tick compares again, so a row clears within half an hour of the release that mends it.
- `dashboard.ui.v1` has a new output field, `Drift.outdated`.

## Checked

The runtime suite of Home drives ticks and Alarms at pinned times against a fake Cloudflare API: a check ends within a
minute; a failed step and a late Alarm wait for the next tick; a real difference is reported again after a release with the
time it was first seen; a difference mended later clears at the next tick. The first-tick CPU test stays within its bound.

## After the merge

At the first half hour after Home's release, 用量 › 配置核对 shows a comparison that ended within about a minute, and no
`config_drift` item for a difference that is gone.
