#!/usr/bin/env node
// The recall Worker's bundle against its budget and the Workers Free script size limit (3 MiB compressed), measured by
// the shared tools/bundle-size: every module `wrangler deploy --dry-run --outdir <dir>` wrote.
//
// BUDGET_GZIP_BYTES is the app's ratchet, well below the limit, so that growth is a decision. It was set on 2026-10-10
// at about 1.2 times the measured bundle (102.8 KiB gzip: recall.ui.v1, recall.ingest.v1, recall.archive.v1 and ops.v1,
// the protobuf-es runtime, the HTTP runtime of proto/ts, packages/edge-auth, the shared scrubber, denylist and
// segmenter). Raise it only in the commit that needs it, saying why there. The UI's own budget is in
// ../web/scripts/js-budget.mjs.
//
//   node ../deploy/bundle-size.mjs "$RUNNER_TEMP/recall-bundle"     (from worker/, after the dry run's --outdir)
import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

// October 12: named device credentials, filtered visits and native JPEG support measure 125.2 KiB gzip.
// A 130 KiB limit covers this requested feature; Workers Free and runtime budgets are unchanged.
// October 27: the shared Ops inference monitor descriptor is gone again, and the bundle measures 125.4 KiB gzip.
// Lowered to 128 KiB with the same modest build headroom.
// November 28: ops.catalog.v1 (its descriptor, the strict input reader and archive_sync_now's run ledger,
// src/ops-catalog.ts) measures 131.8 KiB gzip. Raised to 136 KiB with about the same headroom.
// December 10: the monthly read-back of the Dropbox archive (src/backup.ts drillPass), the drill Recall's platform
// declaration needs, measures 136.2 KiB gzip. Raised to 140 KiB with about the same headroom.
// December 11: splitting the shared wire codec (proto/ts), edge auth's policy check and the backup copy into named
// helpers for the lint size ceilings measures 140.1 KiB gzip. Raised to 141 KiB, admitting only that. With main's
// changes of the same day merged in (the export routes switch and wider deny-list of #498, the backup kit's retired
// tables and edge auth's refusal of an org token) it measures 140.97 KiB, still under 141 KiB.
export const BUDGET_GZIP_BYTES = 141 * 1024;

if (isMain(import.meta.url)) process.exitCode = checkWorkerBundle('The recall app', process.argv[2], BUDGET_GZIP_BYTES);
