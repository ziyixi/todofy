/**
 * The Worker's HTTP surface: the shared owner-app front door (`@ziyixi/worker-kit`, its module comment has the full
 * order). GET /health answers the build; /api/v1/* goes to MoneyState's transcoder after the owner's login and, for a
 * mutation, the CSRF checks; everything else is the page (web/), with the private apps' rows of the app switcher in it.
 */
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { createFrontDoor } from '@ziyixi/worker-kit';
import { authenticate, checkCsrf } from './auth.ts';
import { buildSha, MONEY_OBJECT, REQUEST_ID_HEADER, type Env } from './env.ts';
import { MAX_BODY_BYTES } from './limits.ts';
import { errorResponse, REASONS } from './reasons.ts';

export const handleRequest = createFrontDoor<Env>({
  service: 'money',
  build: buildSha,
  authenticate,
  checkCsrf,
  reasons: REASONS,
  errorResponse,
  api: {
    prefix: '/api/v1/',
    maxBodyBytes: MAX_BODY_BYTES,
    target: (env) => env.MONEY.get(env.MONEY.idFromName(MONEY_OBJECT)),
    requestIdHeader: REQUEST_ID_HEADER,
  },
  assets: (env) => shellAssets(env.ASSETS, env.SHELL),
});
