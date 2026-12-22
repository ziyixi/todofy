/**
 * Worker "todofy": the gateway in front of todofy-core. It answers two kinds of host and holds no data: the owner's page
 * and API (owner.ts) and the hooks hosts, where other programs come with their own credential (hooks.ts). Everything
 * that touches D1, mail payloads or a model is a call of the TodofyCore object (coordinator.ts). See
 * docs/gateway-contract.md.
 */
import '@ziyixi/tracing/worker';
import { newRequestId } from '@ziyixi/worker-kit';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { coordinator } from './coordinator.ts';
import { csv, variable, type Env } from './env.ts';
import { handleHooks } from './hooks.ts';
import { declaredBytes, recordRequest, routeOf, type HostKind } from './metrics.ts';
import { answerApi, service } from './owner.ts';
import { API_DOMAIN } from './ui.ts';

// The named entrypoints other Workers of the account bind; no public route serves any. Ops: ops-v1, for the
// dashboard (contracts/ops-v1). Mail: todofy.mail.v1, for the access its binding's props grant (Tasks, the Personal
// MCP). TodofyUiApi: the page's API, the entry programs call (tools/programs).
export { Ops } from './ops.ts';
export { Mail } from './mail.ts';
export const TodofyUiApi = apiEntrypoint<Env>({
  domain: API_DOMAIN,
  object: (env) => ({ fetch: (request) => answerApi(request, env) }),
});

/** The public host is matched before the hooks hosts. */
function hostKind(env: Env, url: URL): HostKind {
  if (url.hostname === variable(env, 'PUBLIC_HOST')) return 'owner';
  return csv(env, 'TODOFY_HOOKS_HOSTS').includes(url.hostname) ? 'hooks' : 'unknown';
}

export default {
  async fetch(request, env): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    const kind = hostKind(env, url);
    let response: Response | undefined;
    try {
      response = await (kind === 'hooks'
        ? handleHooks({ request, env, url, requestId: newRequestId() })
        : service.fetch(request, env));
      return response;
    } finally {
      recordRequest(env, {
        kind,
        method: request.method,
        route: routeOf(kind, url.pathname),
        // An exception escapes as the runtime's 500.
        status: response?.status ?? 500,
        wallMs: Date.now() - started,
        requestBytes: declaredBytes(request.headers),
        responseBytes: response ? declaredBytes(response.headers) : 0,
      });
    }
  },

  // A failed wake fails the cron invocation, which shows in Workers Logs; the next tick retries.
  async scheduled(_controller, env): Promise<void> {
    const started = Date.now();
    let status = 500;
    try {
      await coordinator(env).wake();
      status = 204;
    } finally {
      const metric = { kind: 'cron', method: 'POST', route: 'wake', requestBytes: 0, responseBytes: 0 } as const;
      recordRequest(env, { ...metric, status, wallMs: Date.now() - started });
    }
  },
} satisfies ExportedHandler<Env>;
