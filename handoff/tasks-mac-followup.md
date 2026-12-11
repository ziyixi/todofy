# Native Mac app for Tasks: after the first release

Branch: none
Status: follow-up
Updated: 2026-12-11

## Remaining

1. The first main run of `.github/workflows/tasks-mac.yml` publishes `tasks-mac-v<VERSION>.<commits>` with
   `Tasks.zip`. Without the release signing secrets it is ad hoc signed and publishes no update feed, so the app
   cannot update itself yet; `tasks/mac/scripts/install.sh` installs the latest release.
2. Release signing identity and Sparkle key as repository secrets, and the public key in
   `tasks/mac/Config/sparkle-public-key`; the next main run then signs and publishes `tasks-mac-appcast`.
3. A machine credential for the app, so it never needs a periodic sign-in; until then it signs in through the
   browser (Settings › Account).
4. When the reminders RPCs reach main, add their features to `tasks/parity/features.toml` (settings in both
   clients or a Mac todo; push devices web only).
