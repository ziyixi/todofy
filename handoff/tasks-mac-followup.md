# Native Mac app for Tasks: after the first release

Branch: none
Status: follow-up
Updated: 2026-12-11

## Remaining

1. The first main run of `.github/workflows/tasks-mac.yml` publishes `tasks-mac-v<VERSION>.<commits>` with the
   signed `Tasks-<version>.zip`, and `appcast.xml` on `tasks-mac-appcast`; `tasks/mac/scripts/install.sh` installs
   it, and later releases arrive through the app's own updater.
2. A machine credential for the app, so it never needs a periodic sign-in; until then it signs in through the
   browser (Settings › Account).

## Done

- The reminders features are in `tasks/parity/features.toml`: the settings in both clients (Mac Settings › General
  edits them, and the Mac's local notifications follow the lead and the summary hour), push devices web only.
