# Find a renamed or removed setting of a Worker before the merge

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

A Worker's release stops at a live binding or variable that nobody declares. Three changes of 2026-12-22 renamed one each and
forgot to list the old name as retired, so Home's release stopped after the merge ([the note](2026-12-22-renamed-settings-in-release.md)).
The same happened to Home on 2026-12-03.

## Done

`tools/cloud-release/retired.py` compares every Worker's declared names (`dashboard/worker/src/drift-desired.json`) with
those of the base commit and fails for each name that is gone and not in `RETIRED_BINDINGS`. CI's Changes job runs it on
branch pushes, next to the check of the handoff files. Secrets are left out: a deploy keeps them.

A second gap showed the same day: the check of the shared release recipe on `main` also read an application whose first
release had not succeeded, found no storage and left `main` red, which held Home's release back. It passes over such an
application now (`unreleased` in `control.py`); its own first release still checks everything.

## Checked

Run on the day's history without the list, it names exactly the three: `home HOME_BACKUPS`, `todofy TODOFY_PUBLIC_HOST` and
`mail-hero NATIVE_BACKUP_AT_UTC`, each in the merge that brought it. With today's list every one of them passes.

On the seventh merge of the day it found a fourth before the merge: `ziyixi-notion-publish DAILY_SYNC_CRON`, whose time the
declared job now holds. It is listed too.
