#!/usr/bin/env node
import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

// Initial native API + chrono/rrule bundle: 109.07 KiB gzip on 2026-10-17, with 20% growth allowance (132 KiB).
// Planning facts, dependencies and Plan moved into Tasks: 137.1 KiB gzip on 2026-10-20, with 20% growth allowance.
// GTD's indexed period report + root-proto descriptors measure 167.1 KiB gzip (2026-10-25).
// A 175 KiB budget admits this requested feature while retaining a small growth ratchet; Free remains 3 MiB.
// The backup's second copy (second-copy.ts and packages/backup-copy) measures 175.7 KiB gzip (2026-11-28): 180 KiB.
// The backup's own steps from packages/backup-kit in place of Tasks' copies measure 180.0 KiB (2026-12-10), 59 bytes
// over: the same code, placed apart from what it compressed against. 181 KiB keeps the ratchet that small.
// Web Push reminders, which the owner asked for (web-push.ts, reminders.ts, reminder-api.ts and their tasks.ui.v1
// messages), measure 187.4 KiB gzip (2026-12-11): 190 KiB.
// Inert mail summaries and the second copy's whole-copy check measure 190.2 KiB gzip in Linux CI (2026-12-11):
// 193 KiB.
export const BUDGET_GZIP_BYTES = 193 * 1024;

if (isMain(import.meta.url)) {
  process.exitCode = checkWorkerBundle('Tasks', process.argv[2], BUDGET_GZIP_BYTES);
}
