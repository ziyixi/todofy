/**
 * Worker "traces" (../../README.md): receives the spans of every service, keeps the few fields worth keeping and
 * answers Home over a service binding. Its own tracing stays off (../../wrangler.toml), or every export would be
 * exported in turn.
 */
import type { Env } from './env.ts';
import { receive } from './ingest.ts';

export { TracesState } from './state.ts';
// traces.query.v1 and ops-v1 for Home's service bindings (no public route).
export { TracesApi } from './service.ts';
export { Ops } from './ops.ts';

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === 'POST' && pathname === '/v1/traces') return receive(request, env);
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
