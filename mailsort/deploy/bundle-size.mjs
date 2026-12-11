#!/usr/bin/env node
// The mailsort Worker's bundle against its budget and the Workers Free script size limit (3 MiB compressed), measured by
// the shared tools/bundle-size: every module `wrangler deploy --dry-run --outdir <dir>` wrote.
//
// BUDGET_GZIP_BYTES is the app's ratchet, well below the limit, so that growth is a decision. It was set on 2026-10-06
// at about 1.2 times the measured bundle (110.0 KiB gzip: mailsort.ui.v1 and ops.v1, the protobuf-es runtime,
// the HTTP runtime of proto/ts, packages/edge-auth and the pipeline). Raise it only in the commit that needs it, saying
// why there. The UI's own budget is in ../web/scripts/js-budget.mjs.
// 2026-10-11: flat-label consolidation adds the owner API and bounded Gmail work; Linux CI measures 135.1 KiB.
// Use a 140 KiB budget with modest build headroom; the platform limit and CPU/model budgets are unchanged.
// 2026-10-24: fallback provenance, accurate counts and explicit unread recheck bring the bundle to about 141 KiB.
// 148 KiB leaves build headroom; this is a code-size check, not a model or spending budget.
//
//   node ../deploy/bundle-size.mjs "$RUNNER_TEMP/mailsort-bundle"     (from worker/, after the dry run's --outdir)
import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

// October 26: bounded recent-read intake and its explicit flow outcome measure 150.1 KiB in Linux CI.
// October 27: the retired Workers AI path, rechecks, label consolidation and Codex usage ledger, and the shared
// inference monitor descriptor leaving ops-v1, bring the bundle to 135.8 KiB. Lowered to 138 KiB with the same modest
// build headroom; platform, CPU, model and spending limits are unchanged.
// October 28: the object's own daily backup and its restore (backup.ts, restore.ts and the BackupRestore IDL) bring
// the bundle to 144.3 KiB. 148 KiB keeps the same modest build headroom.
// November 28: ops.catalog.v1 on the Ops entrypoint (the OpCatalogService descriptor, strict reads and the run ledger of
// backup_now) brings the bundle from 147.0 to 152.2 KiB. 156 KiB keeps the same modest build headroom.
// November 28: the backup's second copy (second-copy.ts and packages/backup-copy) brings it to 156.3 KiB. 160 KiB keeps
// the same modest build headroom.
// December 8: edge-auth's page-load re-login (its fixed sign-in-again page) and the refusal detail bring it to 160.9 KiB
// in Linux CI. 164 KiB keeps the same modest build headroom.
// December 10: the second copy's pull-back into an empty bucket (packages/backup-copy pull.ts) brings it to 164.2 KiB
// in Linux CI. 168 KiB keeps the same modest build headroom.
// December 10: Model Router's private batch RPCs on ModelService (their messages ride in the inference descriptor every
// Router client carries) bring it from 167.9 to 168.3 KiB in Linux CI. 172 KiB keeps the same modest build headroom.
// December 11: the backup kit's retention contract and drill-proven copy (packages/backup-kit write.ts) bring it to
// 172.1 KiB in Linux CI. 176 KiB keeps the same modest build headroom. Splitting the shared wire codec (proto/ts), edge
// auth's policy check and the backup copy into named helpers for the lint size ceilings adds about 0.9 KiB on top, which
// fits under the same 176 KiB.
export const BUDGET_GZIP_BYTES = 176 * 1024;

if (isMain(import.meta.url))
  process.exitCode = checkWorkerBundle('The mailsort app', process.argv[2], BUDGET_GZIP_BYTES);
