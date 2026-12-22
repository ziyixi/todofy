# Release Home, Mail Hero and Todofy past the settings the service framework renamed

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

Home's release stopped twice at 13:19 UTC with `REPAIR_MANUAL_REQUIRED`: its live version still has the binding
`HOME_BACKUPS`, which the configuration calls `BACKUPS` since Home moved to the service framework. The preflight stops at a
live name nobody declares, unless `RETIRED_BINDINGS` (`tools/cloud-release/control.py`) lists it. The running version was
not touched. Two more Workers would have stopped at their next release: Mail Hero (`NATIVE_BACKUP_AT_UTC`, now in the
declaration of its job) and Todofy's gateway (`TODOFY_PUBLIC_HOST`, now `PUBLIC_HOST`).

## Done

- The three names are listed. They point at nothing that goes: the same bucket and the same host under a new name, and a
  time the job declares.
- The list is by Worker, no longer by application: Todofy's core still declares the name that its gateway gave up.
- The nine older entries are gone; verified releases removed those names long ago.

## Checked

Every Worker's declared names at its live release (the `deploy-state` branch) against main: only these three differ. The
tests of `//tools/cloud-release` run each of the three moves through the preflight, and the same name on another Worker, in
another spelling or in a repair still stops.

## After the merge

Deploy releases Home. Its step "Delete the retired secrets" must have run before the change that drops their declarations
(pull request 1041) is merged; otherwise the next preflight finds the old secrets undeclared and stops again.
