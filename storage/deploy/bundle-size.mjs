import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs'

// Ratchet: 128.8 KiB gzip measured locally on 2026-12-07, with the shared stylesheets (@ziyixi/ui-tokens, ui-shell) and
// the server-written app switcher inlined in the owner console (about 3 KiB gzip); 125.5 KiB on 2026-11-28, after the
// manifest cleanup and BackupObjects (117.2 KiB with the state backup and restore, the quota and the Ops entrypoint,
// whose ops.v1 and ops.catalog.v1 descriptors the wire codec checks every answer with; 95.3 KiB before; 94.8
// KiB on 2026-11-04 after the Dropbox space and the object scan; 88.8 KiB on 2026-11-03 with the three-tab owner console
// and request counters; 69.2 KiB on 2026-11-01 with the first owner UI).
export const BUDGET_GZIP_BYTES = 131 * 1024

if (isMain(import.meta.url)) process.exitCode = checkWorkerBundle('Storage', process.argv[2], BUDGET_GZIP_BYTES)
