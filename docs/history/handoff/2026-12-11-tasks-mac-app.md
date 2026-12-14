# Native Mac app for Tasks

Branch: claude/project-thread-pidcuk
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `proto/swift` (SwiftPM `ZiyixiProto`): the wire JSON profile and HTTP transcoding runtime for native clients, the
  twin of `proto/ts`. `proto/tools/gen_swift.py` generates message types, enums and one client per service from a
  `buf build` image; nothing generated is committed.
- `tasks/mac`: SwiftUI app on the same Tasks API (Inbox, Today, Upcoming list/board, projects, labels, filters,
  search, completed, quick edit, details, bulk actions, undo, Plan, Focus, Mail, Goals, GTD) plus menu bar timer and
  quick add, Dock badge, local notifications for timed tasks, a Today widget and Shortcuts actions. Design tokens are
  generated from `packages/ui-tokens` and the web's CSS (`scripts/gen_tokens.py`).
- Web/Mac parity: `tasks/parity/features.toml` (every feature, one-sided ones with a reason, todos that only shrink),
  `feature: <id>` comments in both clients, `//tasks/parity:check` (also checks every API method belongs to a
  feature), shared fixtures run by vitest (`parity.test.ts`) and XCTest. Rule in `tasks/AGENTS.md`.
- `.github/workflows/tasks-mac.yml`: build and test on macOS for every push touching the app's inputs; on main sign,
  publish `tasks-mac-v<version>` and the Sparkle feed on `tasks-mac-appcast`.
- The last four web-only features ported (pause when away, weekly review, Plan's Quick tasks, Plan dependencies):
  the parity todo list is empty. Pause when away and Quick tasks have shared fixtures both test suites run.
- Compiled and unit-tested with SwiftPM on a Mac (Xcode itself only on the runner); the macOS workflow's Xcode
  build and XCTest passed on the branch.

## Remaining

Moved to [handoff/tasks-mac-followup.md](2026-12-14-tasks-mac-followup.md) (archived 2026-12-14).
