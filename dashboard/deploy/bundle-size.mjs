#!/usr/bin/env node
// The Worker "home"'s bundle against its budget and the Workers Free script size limit (3 MiB compressed), measured
// by the shared tools/bundle-size: every module `wrangler deploy --dry-run --outdir <dir>` wrote.
//
// BUDGET_GZIP_BYTES is the dashboard's ratchet, well below the limit, so that growth is a decision. It was set on
// 2026-10-01 at about 1.2 times the measured bundle: 89.5 KiB gzip once ops-v1 moved onto proto/ (the protobuf-es
// runtime, the wire codec with its value rules and ops.v1's descriptors replaced the hand-written schema and
// validate.mjs: +35.2 KiB on 54.3 KiB). Raised on 2026-10-02 to about 1.2 times 116.7 KiB, measured with the production
// dry run when the owner API moved onto dashboard.ui.v1 (92.2 → 116.7 KiB: the shared HTTP transcoder and its path,
// rule and google.rpc.Status code, and the embedded descriptors of dashboard.ui.v1 and google/api, which the route
// table is read from; the views themselves still pass through as HomeState serialized them). Raised on 2026-11-24
// from 140.0 KiB to 150.0 KiB after adding QuotaPlan/SwitchQuotaPlan descriptors, PAID_ALLOWANCES, and dual-plan
// usage serialization raised the measured bundle from <140.0 KiB to 140.3 KiB gzip. Raised on 2026-11-28 from
// 150.0 KiB to 165.0 KiB: HomeState's own backup and restore had brought it to 148.8 KiB, and the incident inbox's
// tables, value checks, state machine and projection (worker/src/items/) to 156.0 KiB gzip. Raised on 2026-11-28 from
// 165.0 KiB to 175.0 KiB: the operation catalog had brought it to 160.3 KiB, and the reader of the compiled ops policy
// (worker/src/ops-policy.ts: its canonical form, closed shapes and registry cross-check) to 166.5 KiB gzip; the rest of
// the guardrails comes next. Raised on 2026-11-28 from 175.0 KiB to 185.0 KiB: the guardrails' tables, switches and own
// items had brought it to 170.8 KiB, and the operation queue HomeState's Alarm runs (worker/src/op-queue.ts, with the
// ops.catalog.v1 client it is the first caller of, the ledger's dispatch and Home's own operations) to 179.6 KiB gzip;
// the guardrails' write paths join it with the connection that calls them. Raised on 2026-11-28 from 185.0 KiB to
// 225.0 KiB: the guardrails' write paths (worker/src/guardrails/gate.ts and the modules only it uses), their first
// caller (OpsAgentApi, OpsReportApi and worker/src/ops-calls.ts) and the embedded descriptor of dashboard.ops.v1 that
// checks every call and answer brought it from 180.3 KiB to 215.8 KiB gzip. Raised on 2026-11-29 from 225.0 KiB to
// 230.0 KiB: Home's reads of Storage's and the Newsletter console's Ops entrypoints and the GitHub Actions reader
// (worker/src/github-actions.ts) brought it to 225.4 KiB gzip. Raised on 2026-11-29 from 230.0 KiB to 235.0 KiB:
// HomeState's signing key of the VPS operations method and its owner API (worker/src/platform-ops-key.ts), and the
// signed client of the deployment daemon's platform.ops.v1 with its embedded descriptor that checks every request and
// answer (worker/src/platform-ops-client.ts) brought it to 232.2 KiB gzip. Raised on 2026-11-30 from 235.0 KiB to
// 245.0 KiB: the owner's passkeys (worker/src/webauthn.ts and passkeys.ts, WebCrypto only, with no third-party
// library) and their dashboard.ui.v1 descriptors took the measured bundle from 232.2 KiB to 242.4 KiB gzip. Raised
// on 2026-11-30 from 245.0 KiB to 260.0 KiB: Home's pages of the incident inbox (worker/src/ops-home.ts, the
// guardrails' Home writes and reads in guardrails/gate.ts, and the descriptors of dashboard.ui.v1's inbox methods) took
// it to 254.0 KiB gzip. Raised on 2026-11-30 from 260.0 KiB to 270.0 KiB: the usage history
// (worker/src/usage-history.ts, its owner methods and Home's operation usage_window, and the descriptors of
// dashboard.ui.v1's usage messages and methods) took it to 264.0 KiB gzip. Raised on 2026-11-30 from 270.0 KiB to
// 275.0 KiB: HomeState's second copy of its backup (worker/src/second-copy.ts with the shared @ziyixi/backup-copy, the
// copy rules the apps' second copies use) took it from 267.7 KiB to 272.2 KiB gzip. Raised on 2026-12-04 from 275.0 KiB
// to 285.0 KiB: the verification-due conditions and the inbox's recovered close (worker/src/verify-due.ts, the
// projection's recovered time and HomeState's closable rule) took it to 275.1 KiB gzip. Raised on 2026-12-10 from
// 285.0 KiB to 295.0 KiB: the offline vault copy's check (worker/src/vault-copy.ts with @ziyixi/ops-kit's credential
// fingerprints, and ops.v1's CredentialFingerprint descriptor) took it from 283.6 KiB to 285.1 KiB gzip. Raised on
// 2026-12-11 from 295.0 KiB to 300.0 KiB: one Prettier layout for every source file took it to 296.8 KiB gzip in CI
// (the bundle keeps the sources' comments and layout, so wrapped lines and trailing commas count). Raised on 2026-12-11
// from 300.0 KiB to 305.0 KiB: the operations guardrails (worker/src/connection-renewal.ts, the workflows' states read
// in worker/src/github-actions.ts, the wider merge watch in worker/src/infra-changes.ts and their ops.v1 descriptors)
// took it to 301.4 KiB gzip in CI. Raised on 2026-12-11 from 305.0 KiB to 310.0 KiB: the passkey on Home's relaxations
// (worker/src/passkeys.ts's purposes, registration proof and audit, the guardrails' purposeOpen, the inbox's passkey
// activity and their dashboard.ui.v1 descriptors) took it to 304.9 KiB gzip as Bazel's node measures it. Splitting the
// shared wire codec (proto/ts), edge auth's policy check and the backup copy into named helpers for the lint size
// ceilings adds about 0.8 KiB gzip on top (each helper adds its call and esbuild's name wrapper), which fits under the
// same 310.0 KiB. Raise it only in the commit that needs it, saying why there.
//
//   node ../deploy/bundle-size.mjs "$RUNNER_TEMP/home-bundle"     (from worker/, after the dry run's --outdir)
import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

export const BUDGET_GZIP_BYTES = 310 * 1024;

if (isMain(import.meta.url)) process.exitCode = checkWorkerBundle('The dashboard', process.argv[2], BUDGET_GZIP_BYTES);
