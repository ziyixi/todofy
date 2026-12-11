# Native Mac app for Tasks

Branch: claude/project-thread-pidcuk
Status: in-progress
Updated: 2026-12-11

## Done

- `proto/swift` (SwiftPM `ZiyixiProto`): the wire JSON profile and HTTP transcoding runtime for native clients, the
  twin of `proto/ts`. `proto/tools/gen_swift.py` generates message types, enums and one client per service from a
  `buf build` image; nothing generated is committed.
- `tasks/mac`: SwiftUI app on the same Tasks API (Inbox, Today, Upcoming list/board, projects, labels, filters,
  search, completed, quick edit, details, bulk actions, undo, Plan, Focus, Mail, Goals, GTD) plus menu bar timer and
  quick add, Dock badge, local notifications for timed tasks, a Today widget and Shortcuts actions. Design tokens are
  generated from `packages/ui-tokens` and the web's CSS (`scripts/gen_tokens.py`).
- Shared behaviour fixtures in `tasks/parity/fixtures`, run by XCTest.

## Remaining

- Feature manifest `tasks/features.toml` with its CI check and web markers.
- macOS CI job and GitHub Release (`tasks-mac-v…`) with a Sparkle appcast.
- Machine credential for the app so it never needs a periodic sign-in.
- First build and test run on a Mac, then the first release.
