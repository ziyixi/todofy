/**
 * Worker "home" (docs/design.md). The fetch and scheduled handlers only authenticate, route and call
 * the HomeState object over RPC (Workers Free: 10 ms CPU per invocation); HomeState does the work
 * (30 s CPU per invocation).
 */
import '@ziyixi/tracing/worker';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import type { Env } from './env.ts';
import { answerApi, API_DOMAIN, handleRequest } from './http.ts';
import { HOME_OBJECT } from './state.ts';

export { HomeState } from './state.ts';
export { HomeApi } from './mcp.ts';
// Bound only by Personal MCP (role props) and by a reserved private app (app props); no public route reaches them.
export { OpsAgentApi } from './ops-agent.ts';
export { OpsReportApi } from './ops-report.ts';
// Bound by every owner Worker's SHELL: the private apps' switcher rows (shell-apps.ts).
export { ShellApps } from './shell-apps.ts';

/**
 * The pages' API for another Worker of the account: the entry programs call (tools/programs), which never passes on what
 * only the owner does in person (EFFECT_PAGE_ONLY: approvals, passkeys, whatever opens more).
 */
export const HomeUiApi = apiEntrypoint<Env>({
  domain: API_DOMAIN,
  object: (env) => ({ fetch: (request) => answerApi(request, env) }),
});

export default {
  fetch(request, env): Promise<Response> {
    return handleRequest(request, env);
  },

  // Awaited rather than waitUntil: a cron invocation may run 15 min wall time, waitUntil only 30 s
  // after the handler returns. A failed tick fails the invocation (Workers Logs); the next one retries.
  async scheduled(controller, env): Promise<void> {
    const stub = env.HOME.get(env.HOME.idFromName(HOME_OBJECT));
    await stub.tick(controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
