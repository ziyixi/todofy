import { withShellApps } from '@ziyixi/ui-shell/inject';
import { accessRelogin } from '@ziyixi/edge-auth';
import { BACKUP_PREFIX, handleBackupAPI } from './backup';
import type { Env } from './types';
import { handleAPI, refusedResponse } from './api';
import { API_PREFIX } from './api-v2';
import { emailHandler } from './ingest';
import { AccessRefused, authenticate, HttpError, json, privateResponse } from './security';

export { MailCoordinator } from './coordinator';
export { Ops } from './ops';
export { MailIntake } from './mail-intake-entry';

export async function fetchHandler(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname;
  try {
    if (path === '/health/live' && ['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }
    if (
      env.MAINTENANCE_MODE === 'true' &&
      !['GET', 'HEAD'].includes(request.method) &&
      path !== BACKUP_PREFIX + '/reconcile-writer'
    ) {
      // Before authentication, as always: the owner API answers its google.rpc.Status, every other path its envelope.
      if (path.startsWith(API_PREFIX)) return refusedResponse('MAINTENANCE');
      return privateResponse(json({ error: { code: 'maintenance', message: '维护中，请稍后重试' } }, 503));
    }
    if (path.startsWith(BACKUP_PREFIX + '/')) return await handleBackupAPI(request, env);
    if (path.startsWith('/api/')) return await handleAPI(request, env);
    await authenticate(request, env);
    if (path === '/health/ready' && ['GET', 'HEAD'].includes(request.method)) {
      await env.DB.prepare('SELECT 1').first();
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }
    if (!['GET', 'HEAD'].includes(request.method)) {
      return privateResponse(json({ error: { code: 'method_not_allowed', message: '不支持此请求方法' } }, 405));
    }
    // Authentication happens before every asset, including SPA fallback. Disabling
    // workers.dev and preview URLs is additional protection, not the auth boundary.
    return privateResponse(await withShellApps(await env.ASSETS.fetch(request), env.SHELL));
  } catch (error) {
    if (error instanceof AccessRefused) {
      // A page load Access let through but this check refused: Access logs in again (edge-auth SPEC.md §5.6).
      const relogin = accessRelogin(request, error.refusal);
      if (relogin !== null) return privateResponse(relogin);
    }
    if (error instanceof HttpError)
      return privateResponse(json({ error: { code: error.code, message: error.message } }, error.status));
    // Provider errors can include SQL, keys, or URLs. Do not reflect or log them.
    return privateResponse(json({ error: { code: 'service_unavailable', message: '服务暂不可用，请稍后重试' } }, 503));
  }
}

export default {
  fetch: fetchHandler,
  email: emailHandler,
} satisfies ExportedHandler<Env>;
