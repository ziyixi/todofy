# Verify new readers against the settings they will receive

Branch: codex/h40-candidate-config
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The build job validates the candidate image against the published bundle in a temporary directory. A new
account with no published branch gets a notice. A missing file on an existing branch, a refused bundle and
any failed validation stop the check. Changing the budget reader on a branch also tests the base settings.

The new command and job wiring cases failed on the old version. An invalid synthetic base previously
passed but now fails the settings target. The actual Git base passes. Nine fresh checks passed including
release workflow fixtures, type, style, workflow audit, documentation and handoff. No live settings were read
or changed locally. Check the selected image job in CI.
