/** The owner API over a service binding, such as for the owner's assistant; the browser's authentication stays separate. */
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { PRIVATE_API_HEADER, REQUEST_ID_HEADER, WATCH_OBJECT, type Env } from './env.ts';
import { API_PREFIX } from './http.ts';
import { API_DOMAIN, REASONS } from './reasons.ts';

export const WatchApi = apiEntrypoint<Env>({
  domain: API_DOMAIN,
  reasons: REASONS,
  prefix: API_PREFIX,
  requestIdHeader: REQUEST_ID_HEADER,
  object: (env) => ({
    fetch: (request) => {
      const headers = new Headers(request.headers);
      headers.set(PRIVATE_API_HEADER, 'true');
      return env.WATCH.get(env.WATCH.idFromName(WATCH_OBJECT)).fetch(new Request(request, { headers }));
    },
  }),
});
