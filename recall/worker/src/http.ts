/**
 * The Worker's HTTP surface (../../docs/design.md §2.1): the shared owner-app front door (`@ziyixi/worker-kit`, its
 * module comment has the full order) with Recall's pieces. It stays thin (Workers Free: 10 ms of CPU per request): it never
 * parses an upload, a search or a feed page; it checks the caller and makes one call to RecallState.
 *
 * - /api/machine/*: the machine routes, checked first and by their own bearer tokens (machine.ts), never by Access;
 * - GET /health: the build, without data;
 * - everything else needs the owner's Access JWT, verified here (the whole host is behind Access as well):
 *   - /api/v1/*: RecallUiService (proto/recall/ui/v1). Every method but GET, HEAD and OPTIONS needs the same-origin
 *     Origin and the custom CSRF header and JSON media type, checked here before the body is read; the request then goes to
 *     RecallState, whose transcoder answers it;
 *   - GET /api/csrf: static compatibility token `1`, without a cookie (transport, not part of the service);
 *   - GET /api/dropbox/callback: where Dropbox sends the owner's browser back after its authorization page (transport:
 *     the browser follows Dropbox's redirect with the owner's Access cookie, so it needs no Bypass); RecallState checks
 *     the state once and keeps the token, and the browser goes on to /settings?dropbox=<outcome> (303);
 *   - everything else (GET and HEAD): the UI's static files, through the single-page fallback.
 *
 * Every response carries the private headers (no-store, nosniff, no referrer, never framed, the strict CSP). A refusal
 * is a google.rpc.Status body and one log line with the request ID, status and reason only, never a path or a URL.
 */
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { createFrontDoor } from '@ziyixi/worker-kit';
import { machineError, toResponse } from './answers.ts';
import { authenticate, checkCsrf } from './auth.ts';
import { CALLBACK_PATH } from './backup.ts';
import { buildSha, RECALL_OBJECT, REQUEST_ID_HEADER, type Env } from './env.ts';
import { MAX_BODY_BYTES } from './limits.ts';
import { handleMachine, MACHINE_PREFIX } from './machine.ts';
import { errorResponse, REASONS } from './reasons.ts';

export const API_PREFIX = '/api/v1/';

const recall = (env: Env) => env.RECALL.get(env.RECALL.idFromName(RECALL_OBJECT));

export const handleRequest = createFrontDoor<Env>({
  service: 'recall',
  build: buildSha,
  authenticate,
  checkCsrf,
  reasons: REASONS,
  errorResponse,
  api: { prefix: API_PREFIX, maxBodyBytes: MAX_BODY_BYTES, target: recall, requestIdHeader: REQUEST_ID_HEADER },
  assets: (env) => shellAssets(env.ASSETS, env.SHELL),
  beforeLogin: async ({ request, env, url, requestId, head }) => {
    if (url.pathname !== '/api/machine' && !url.pathname.startsWith(MACHINE_PREFIX)) return undefined;
    try {
      const machine = await handleMachine(request, env, url, requestId);
      return { response: machine.response, reason: machine.reason };
    } catch {
      // RecallState or R2 failed: the machine routes' own Status, with the Retry-After every caller honors.
      const answer = machineError('UNAVAILABLE', requestId, { 'retry-after': '60' });
      return { response: toResponse(answer, head), reason: answer.reason };
    }
  },
  owner: async ({ request, env, url, requestId, head, methodNotAllowed }) => {
    if (url.pathname !== CALLBACK_PATH) return undefined;
    if (request.method !== 'GET' && !head) return methodNotAllowed('GET, HEAD');
    let outcome = 'failed';
    try {
      if (!head) outcome = await recall(env).dropboxCallback(url.search, requestId);
    } catch {
      // RecallState failed: the browser goes back with 'failed'.
    }
    // A fixed same-origin path: the code and the state leave the address bar.
    return { response: new Response(null, { status: 303, headers: { location: `/settings?dropbox=${outcome}` } }) };
  },
});
