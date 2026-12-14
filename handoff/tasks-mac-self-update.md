# Tasks Mac app installs its own updates

Branch: claude/project-thread-ivujgt
Status: in-progress
Updated: 2026-12-14

## Done

- Sparkle downloaded updates but installed them only at quit; the owner's app runs from login to logout, so a
  release downloaded on 2026-12-12 waited unapplied and later ones were not taken. The updater now takes over the
  install (`willInstallUpdateOnQuit`) and installs and relaunches when the app is unused (`UpdateTiming` in TasksKit:
  in the background, or ten minutes without input; never with task details or a catalog editor open).
- `install.sh` waits for the app and any Sparkle installer to exit, drops Sparkle's staged download, checks the
  copied version (three tries) and that the app started. Its first run on the owner's Mac had quit the app while
  Sparkle's staged older update replaced the fresh copy.

## Remaining

- Branch CI, merge, release; install that release with the new `install.sh` (the installed 1.0.2917 still waits for
  a quit). The next release after it must arrive by itself.

## Evidence

- On the owner's Mac (SwiftPM with the Sparkle 2.10.1 xcframework): the app builds with the delegate linked;
  `UpdateTimingTests` pass; the branch `install.sh` reinstalled 1.0.2917, verified it and relaunched it.

## After release

- After the next Tasks Mac release, the owner's `/Applications/Tasks.app` shows the new version without anyone
  running `install.sh` (`PlistBuddy -c "Print :CFBundleShortVersionString"`).
