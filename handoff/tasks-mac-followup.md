# Native Mac app for Tasks: after the first release

Branch: none
Status: follow-up
Updated: 2026-12-11
Area: tasks
Check: owner: verify native Tasks Mac app checks after release

## Remaining

1. The installed app takes a later release through its own updater (Sparkle, `tasks-mac-appcast`).

## Done

- The app signs in with its own Access service token (client ID in the Tasks Worker var `ACCESS_SERVICE_TOKENS`) and
  loaded Today on the owner's Mac without a browser session (2026-12-11). On a rebuild in another account the var
  names the old account's token (fail closed) until the new token's client ID replaces it.
- The first main runs of `.github/workflows/tasks-mac.yml` published signed releases with the update feed, and
  `tasks/mac/scripts/install.sh` installed one on the owner's Mac.
- The reminders features are in `tasks/parity/features.toml`: the settings in both clients (Mac Settings › General
  edits them, and the Mac's local notifications follow the lead and the summary hour), push devices web only.
