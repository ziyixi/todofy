# Tasks: Web Push reminders for the home-screen app

Branch: claude/project-thread-sjjz21
Status: merged
Archived: 2026-12-11

## Done

- Owner 2026-12-11: the iPhone home-screen app should push. Reminders are now in Tasks' scope (`docs/design.md`
  "Reminders").
- `tasks.ui.v1`: `ReminderSettings` (singleton, value write) with Get/UpdateReminderSettings; `PushDevice` with
  List/Create/Delete/TestPushDevice. Subscriptions are input-only and never answered back.
- Worker: `web-push.ts` (VAPID ES256 token, RFC 8291 aes128gcm with WebCrypto, known push hosts only), `reminders.ts`
  (settings, self-made VAPID key, devices, cursor and next time in the jobs object's storage; timed and summary pushes;
  grouping; 404/410 deletes a device), `reminder-api.ts` (validation, messages, `remindersChanged` after task writes from
  the owner API and TasksApi). `TaskJobs.alarm()` runs reminders after the jobs and ends a wake that pushed.
- Web: More › Notifications (`NotificationsDialog`: this device on/test/off, reminder options, device list), `push.ts`
  (subscribe, re-save on open, badge from Today's count), `sw.js` push and notificationclick handlers. A Safari tab on
  an iPhone explains the Home Screen step.
- Feature markers for the web/Mac parity manifest: `reminders.settings` (both clients), `reminders.push-devices`
  (web only).

## Evidence

- Local: `//proto/tools:api_lint_test`, `lint_test`, `format_test`, `schema_test`; worker tsc and `//tasks/worker:lint`;
  `web-push_test` (RFC 8291 Appendix A body byte for byte, VAPID signature verified, host list);
  `runtime_reminders_test` (real D1 at fixed clocks, pushes decrypted with the synthetic subscription's key: time,
  edits, summary, lateness, grouping, lead, 404/410); `runtime_push-api_test` (settings, devices, test push, refusals);
  web tsc, `//tasks/web:lint`, all web unit tests, `//tools/css:check`, Playwright `notifications.spec.ts` (new, 3)
  with phone-layout and sidebar-resize.
- Headless Chromium has no push service: the browser spec fakes PushManager and the permission; the Worker's fake push
  host accepts. Apple delivery itself is checked on the owner's phone after release.

## After merge

- On the iPhone: Safari, tasks site, Share › Add to Home Screen, open from the icon, More › Notifications › Turn on
  notifications › Allow, then Send a test.
