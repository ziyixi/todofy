import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

// Ratchet: 151.2 KiB gzip measured locally on 2026-12-11 with the Worker's key gate, append keys, the refused-key
// counter and the native-snapshot drill (machine-gate.ts, access.ts, refusals.ts, drill-snapshot.ts; budget 153 KiB);
// 147.4 KiB gzip measured locally on 2026-12-11 with the code backup's fixed client and its two signals
// (code-backup.ts, budget 150 KiB); 146.8 KiB gzip measured in CI on 2026-12-11 after one Prettier layout for every source file (the bundle
// keeps the sources' comments and layout; budget 148 KiB); about 142 KiB gzip on 2026-12-10 with the second copy of the VPS's backups (vps-copy.ts and its Alarm job,
// 140.2 KiB measured in CI before the pull-back; budget 146 KiB); 139.0 KiB gzip measured in CI on 2026-12-10, with
// BackupObjects `get` for the second copies' pull-back (budget 142 KiB); 137.1 KiB gzip measured in CI on 2026-12-09,
// with the monthly restore drill (drill.ts: the manifest plan,
// streamed gzip/sha256 part checks, the scratch-object load and the Dropbox copy listing, about 8 KiB gzip); 128.8 KiB
// gzip measured locally on 2026-12-07, with the shared stylesheets (@ziyixi/ui-tokens, ui-shell) and
// the server-written app switcher inlined in the owner console (about 3 KiB gzip); 125.5 KiB on 2026-11-28, after the
// manifest cleanup and BackupObjects (117.2 KiB with the state backup and restore, the quota and the Ops entrypoint,
// whose ops.v1 and ops.catalog.v1 descriptors the wire codec checks every answer with; 95.3 KiB before; 94.8
// KiB on 2026-11-04 after the Dropbox space and the object scan; 88.8 KiB on 2026-11-03 with the three-tab owner console
// and request counters; 69.2 KiB on 2026-11-01 with the first owner UI).
export const BUDGET_GZIP_BYTES = 153 * 1024;

if (isMain(import.meta.url)) process.exitCode = checkWorkerBundle('Storage', process.argv[2], BUDGET_GZIP_BYTES);
