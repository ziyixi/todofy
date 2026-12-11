# Native Mac app for Tasks: after the first release

Branch: none
Status: follow-up
Updated: 2026-12-11

## Remaining

1. The app's machine credential (#500 added the Access service token and the Worker's check): dispatch Infra apply
   with the reconcile's expect line (create 2, update 1: the Tasks application's policy list), commit the token's
   client ID as the Tasks Worker var `ACCESS_SERVICE_TOKENS` (an identifier; the client secret never enters the
   repository) and release Tasks; then the app signs in with the token and loads without a browser session. Until
   then it signs in through the browser (Settings › Account).
2. The installed app takes a later release through its own updater (Sparkle, `tasks-mac-appcast`).

## Done

- The first main runs of `.github/workflows/tasks-mac.yml` published signed releases with the update feed, and
  `tasks/mac/scripts/install.sh` installed one on the owner's Mac.

- The reminders features are in `tasks/parity/features.toml`: the settings in both clients (Mac Settings › General
  edits them, and the Mac's local notifications follow the lead and the summary hour), push devices web only.
