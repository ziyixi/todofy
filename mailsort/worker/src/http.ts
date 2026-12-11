/**
 * The Worker's HTTP surface (../../docs/design.md §9): the shared owner-app front door (`@ziyixi/worker-kit`, its module
 * comment has the full order) with Mailsort's pieces. The whole host is behind Cloudflare Access, and the Worker
 * verifies the owner's Access JWT itself on every path but /health:
 *
 * - /api/v2/*: MailsortUiService (proto/mailsort/ui/v2), and /api/v1/backupStatus with its :restoreBackup:
 *   common.backup.v1's BackupService. Every method but GET, HEAD and OPTIONS needs the same-origin Origin and the custom
 *   CSRF header and JSON media type, checked before the body is read; the request then goes to MailsortState
 *   (state.ts), whose transcoders answer it. This handler stays thin (Workers Free: 10 ms of CPU): the JWT, the CSRF
 *   token and one call to the object;
 * - every other /api/v1 path: the API before 2026-10-10 (mailsort.ui.v1), which only a page loaded before the update calls: 410
 *   RELOAD_REQUIRED in the same google.rpc.Status, whose LocalizedMessage that page shows (刷新页面), for one release
 *   (until 2026-11-10, ../../../docs/history.md); answered before the CSRF check, since an old page's token may be
 *   stale too;
 * - GET /api/csrf: static compatibility token `1`, without a cookie (transport, not part of the service);
 * - GET /health: the build, without data;
 * - POST /__dev/clock?now=<ms> and /__dev/step?now=<ms>: local development and the smoke test only (`wrangler dev` with
 *   DEV_AUTH_BYPASS and DEV_MANUAL_ALARMS, a loopback request) move MailsortState's clock and run one alarm pass against
 *   the fake Gmail and fake Model Router; production never sets either variable, so these paths are the UI's there;
 * - everything else (GET and HEAD): the UI's static files, through the single-page fallback.
 *
 * Every response carries the private headers (no-store, nosniff, no referrer, never framed, the strict CSP). A refusal
 * is a google.rpc.Status body and one log line with the request ID, status and reason only, never a path or a URL.
 */
import { RpcError } from '@ziyixi/proto/rpc-status';
import { createFrontDoor } from '@ziyixi/worker-kit';
import { authenticate, checkCsrf } from './auth.ts';
import { buildSha, MAILSORT_OBJECT, REQUEST_ID_HEADER, type Env } from './env.ts';
import { MAX_BODY_BYTES } from './limits.ts';
import { errorResponse, REASONS } from './reasons.ts';

export { newRequestId } from '@ziyixi/worker-kit';

export const API_PREFIX = '/api/v2/';
/** common.backup.v1's BackupService resource, outside the prefix: ahead of the retired version's answer below. */
export const BACKUP_STATUS_PATH = '/api/v1/backupStatus';
/** The paths of mailsort.ui.v1: 410 RELOAD_REQUIRED for one release. */
const OLD_API_PREFIX = '/api/v1/';

const mailsort = (env: Env) => env.MAILSORT.get(env.MAILSORT.idFromName(MAILSORT_OBJECT));

export const handleRequest = createFrontDoor<Env>({
  service: 'mailsort',
  build: buildSha,
  authenticate,
  checkCsrf,
  reasons: REASONS,
  errorResponse,
  api: {
    prefix: API_PREFIX,
    mixins: [BACKUP_STATUS_PATH],
    maxBodyBytes: MAX_BODY_BYTES,
    target: mailsort,
    requestIdHeader: REQUEST_ID_HEADER,
  },
  assets: (env) => env.ASSETS,
  owner: ({ url, fail }) => {
    if (url.pathname !== '/api/v1' && !url.pathname.startsWith(OLD_API_PREFIX)) return Promise.resolve(undefined);
    const { code, message } = REASONS.RELOAD_REQUIRED;
    return Promise.resolve(fail(new RpcError(code, 'RELOAD_REQUIRED', message, { httpStatus: 410 })));
  },
  devClock: (env) => (env.DEV_MANUAL_ALARMS === 'true' ? mailsort(env) : null),
});
