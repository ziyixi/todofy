/**
 * The Worker's HTTP surface: the shared owner-app front door (`@ziyixi/worker-kit`, its module comment has the full
 * order). GET /health answers the build; /api/v1/* goes to MoneyState's transcoder after the owner's login and, for a
 * mutation, the CSRF checks; everything else is the page.
 */
import { createFrontDoor } from '@ziyixi/worker-kit';
import { authenticate, checkCsrf } from './auth.ts';
import { buildSha, MONEY_OBJECT, REQUEST_ID_HEADER, type Env } from './env.ts';
import { MAX_BODY_BYTES } from './limits.ts';
import { errorResponse, REASONS } from './reasons.ts';

/** The page until the app has its own (../../docs/design.md "Page"): it says what the address is. */
const PAGE = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>钱的流向</title>
<h1>钱的流向</h1>
<p>钱从哪来、花到哪去。页面还在做，账已经可以收了。</p>
</html>
`;

const page = {
  fetch: (request: Request): Promise<Response> =>
    Promise.resolve(
      new URL(request.url).pathname === '/'
        ? new Response(request.method === 'HEAD' ? null : PAGE, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        : new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } }),
    ),
};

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
  assets: () => page,
});
