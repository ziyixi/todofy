# Native Mac app for Tasks: after the first release

Branch: none
Status: merged
Archived: 2026-12-14
Area: tasks
Check: owner: verify native Tasks Mac app checks after release

## Done

- The installed app takes later releases through its own updater (Sparkle, `tasks-mac-appcast`). Until 2026-12-14
  Sparkle only downloaded them and waited for a quit; since #651 the app installs a downloaded update itself once
  unused. Verified on the owner's Mac on 2026-12-14: `install.sh` installed 1.0.2922, and at the next hourly feed
  check the app installed 1.0.2923 (#652's release) and relaunched without anyone running the script.
- The app signs in with its own Access service token (client ID in the Tasks Worker var `ACCESS_SERVICE_TOKENS`) and
  loaded Today on the owner's Mac without a browser session (2026-12-11). On a rebuild in another account the var
  names the old account's token (fail closed) until the new token's client ID replaces it.
- The first main runs of `.github/workflows/tasks-mac.yml` published signed releases with the update feed, and
  `tasks/mac/scripts/install.sh` installed one on the owner's Mac.
- The reminders features are in `tasks/parity/features.toml`: the settings in both clients (Mac Settings › General
  edits them, and the Mac's local notifications follow the lead and the summary hour), push devices web only.
