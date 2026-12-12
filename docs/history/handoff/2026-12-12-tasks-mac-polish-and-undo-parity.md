# Polish Tasks Mac notifications, safe release, and shared Undo parity

Branch: feat/tasks-mac-polish-and-undo-parity
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Completed

- Added `view = "reminders"` in `tasks/worker/src/task-read.ts` (and documented in `proto/tasks/ui/v1/tasks_ui_service.proto`) returning open timed tasks and executable steps across active projects, matching Web Push reminders (`tasks/worker/src/reminders.ts`), with a runtime test in `tasks/worker/test/runtime/reminders.test.ts`.
- Polished the Tasks Mac app (`tasks/mac/Sources/`):
  - Installed `UNUserNotificationCenterDelegate` in `NativeSurfaces.swift` to show foreground banners/sound and route clicks via `userInfo["task"]` to `openTask` or Today (reopening the main window when closed).
  - Updated `NativeSurfaces.refreshReminders()` to read `view = "reminders"` (plus `upcoming` for tomorrow's morning summary) and updated `scheduleNotifications()` and `ReminderPlan.summary` to schedule tomorrow's summary after today's hour passes while deduplicating tasks by ID and excluding steps from Today's summary.
  - Synced `todayCount` and Dock badge on every refresh and toggle (`syncDockBadge()`), and distinguished `taskCompleted` from `taskReopened` in `AppModel.applyCompletion`.
  - Throttled `didBecomeActiveNotification` refreshes to 60s and surfaced `catalogError` with a Retry button in `RootView.swift`; removed dead `dropTarget` state from `TaskRows.swift`.
  - Restored `⌘N` for New Task and preserved `credential.json` if Keychain import fails in `TasksApp.swift`.
  - Required `label: String` on `KitSwitch` (`showLabel = true` default) and added descriptive accessibility labels across Settings, TaskEditor, and TaskListPage.
- Hardened Tasks Mac release and install:
  - `.github/workflows/tasks-mac.yml`: fail closed on `main` if `TASKS_MAC_SPARKLE_PRIVATE_KEY` is configured without a valid release signing identity (`TASKS_MAC_SIGNING_P12` and `TASKS_MAC_SIGNING_PASSWORD`), preventing ad-hoc builds from entering `tasks-mac-appcast`.
  - `tasks/mac/scripts/install.sh`: added optional `TASKS_MAC_CERT_SHA1` / `--cert-sha1 <40-hex>` leaf-certificate pinning with input validation and no hardcoded personal certificate fingerprint.
- Added shared batch/undo planning contract parity across Lean, Web, and Mac:
  - Exported additive `undo_plan` from `contracts/task-lifecycle-v2/TaskLifecycle.lean` (verified against `Cases.targets` and `undoOf`) into `tasks/parity/fixtures/undo-plan.json`, synced by `//tasks/parity:undo_plan_sync_test`.
  - Extracted shared logic into `tasks/web/src/undo-plan.ts` (used by `useTaskActions.ts` and verified in `parity.test.ts`) and `tasks/mac/Sources/TasksKit/UndoPlan.swift` (used by `AppModel.swift` and verified in `ParityFixtureTests.swift`).
- Verified locally with `//contracts/task-lifecycle-v2:check`, `//tasks/parity:check`, `//tasks/mac:check`, `//tasks/web:check`, `//tasks/worker:check`, `//proto:check`, SwiftPM `TasksApp`/`TasksKit` build + `TasksKitTests` + `ZiyixiProtoTests`, Ruff, and `handoff_privacy.py`.
