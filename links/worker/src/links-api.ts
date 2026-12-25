/**
 * LinksApi: the owner API for another Worker of the account, the entry programs call (tools/programs). It has no
 * address; the binding is the credential and says what it opens (@ziyixi/worker-kit entrypoint). No browser sends these
 * requests, so there is no login, Origin or CSRF header to check; every other check is the page's own.
 */
import { HttpTranscoder } from '@ziyixi/proto/http-transcoder';
import { LinksUiService } from '@ziyixi/proto/links/ui/v1/links_ui_service_pb';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { REQUEST_ID } from '@ziyixi/worker-kit/owner-service';
import { handlers, linksError, type ApiContext } from './api.ts';
import { withLimits, type Env } from './env.ts';
import { checkRestored } from './gate.ts';
import { API_DOMAIN, API_OPTIONS, API_PREFIX } from './http.ts';

// The entrypoint has checked what the binding opens before it passes a request on.
const authorize = (_request: Request, _route: unknown, { env }: ApiContext) => checkRestored(env);
const api = new HttpTranscoder(LinksUiService, handlers, { ...API_OPTIONS, authorize });

async function answer(request: Request, env: Env): Promise<Response> {
  const requestId = request.headers.get(REQUEST_ID) ?? '';
  const result = await api.handle(request, { env, now: Date.now() }, requestId);
  return result?.response ?? api.errorResponse(linksError('NOT_FOUND'), requestId);
}

export const LinksApi = apiEntrypoint<Env>({
  domain: API_DOMAIN,
  prefix: API_PREFIX,
  object: (env) => ({ fetch: (request) => answer(request, withLimits(env)) }),
});
