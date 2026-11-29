/**
 * Ops (contracts/ops-v1): Home's read-only view of the Newsletter console through a service binding
 * (`service = "newsletter-console"`, `entrypoint = "Ops"`), never a public route; Home's binding is a later release.
 * status() checks the console's own configuration and asks its static assets for the page (ops-status.ts builds the
 * answer); it reads nothing from Newsletter, sends nothing upstream and writes nothing. There is no guard: setGuard
 * refuses, as for the other unguarded apps.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type { Env } from './env.ts';
import { ownerAuthConfigured } from './http.ts';
import { consoleStatus, consoleUrl } from './ops-status.ts';
import { upstreamOrigin } from './upstream.ts';

/** Where the assets are asked for the page when PUBLIC_HOST is unusable: the binding serves by path. */
const FALLBACK_URL = 'https://newsletter-console.invalid/';

/** Whether the static assets answer the page, as http.ts asks them for any path that is not the API. */
async function pageServed(env: Env, url: string): Promise<boolean> {
  try {
    const response = await env.ASSETS.fetch(new Request(url));
    const html = (response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html');
    await response.body?.cancel();
    return response.status === 200 && html;
  } catch {
    return false;
  }
}

export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService {
  async status(): Promise<wire.OpsStatus> {
    const uiUrl = consoleUrl(this.env.PUBLIC_HOST);
    const [access, ui] = await Promise.all([
      ownerAuthConfigured(this.env).catch(() => false),
      pageServed(this.env, uiUrl ?? FALLBACK_URL),
    ]);
    return consoleStatus({ access, upstream: upstreamOrigin(this.env.NEWSLETTER_ORIGIN) !== null, ui, uiUrl }, Date.now());
  }

  setGuard(): Promise<wire.GuardState> {
    return Promise.reject(new Error('invalid_input'));
  }
}
