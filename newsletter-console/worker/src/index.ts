/**
 * The Newsletter console: the owner's page, and newsletter.ui.v1 behind the owner's login (@ziyixi/worker-kit
 * owner-service). Newsletter's SQLite database is the record and Newsletter answers every method itself; this Worker
 * forwards each read with the login it has just verified (upstream.ts) and holds no data and no credential of its own.
 *
 * `Ops` is Home's view of the console's own availability. Newsletter itself (the engine, its runs and its backup) is
 * Fleet's to report: the console cannot read it without the owner's own login, and never tries.
 */
import '@ziyixi/tracing/worker';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { statelessStatus } from '@ziyixi/ops-kit/stateless';
import type { ServiceHandlers } from '@ziyixi/proto/http-transcoder';
import { NewsletterUiService } from '@ziyixi/proto/newsletter/ui/v1/newsletter_ui_service_pb';
import { shellAssets, type ShellAppsSource } from '@ziyixi/ui-shell/inject';
import { ownerApi, ownerService, type OwnerCall, type OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';
import { forward, ownerAssertion, upstreamOrigin } from './upstream.ts';
import { SIGNALS } from './signals.ts';

interface Env extends OwnerServiceEnv {
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher. */
  readonly SHELL?: ShellAppsSource;
  /** https://<platform runtime host>, where Newsletter answers newsletter.ui.v1 under /api/newsletter/v1/. */
  readonly NEWSLETTER_ORIGIN?: string;
}

/** Forwards a read and logs one line for it: the method and how it ended, never a path value, query, body or token. */
const read =
  (rpc: string) =>
  (_message: unknown, { env, request, requestId, now }: OwnerCall<Env>) =>
    forward({
      url: new URL(request.url),
      assertion: ownerAssertion(request),
      origin: env.NEWSLETTER_ORIGIN,
      report: (upstream) => {
        const ms = Date.now() - now;
        console.log(JSON.stringify({ event: 'newsletter_console_read', request_id: requestId, rpc, upstream, ms }));
      },
    });

/** Every method of the service is a read that Newsletter answers. */
const reads = Object.fromEntries(Object.keys(NewsletterUiService.method).map((rpc) => [rpc, read(rpc)]));

const service = ownerService<Env>({
  app: 'newsletter-console',
  domain: 'news.ziyixi.science',
  api: ownerApi(
    NewsletterUiService,
    reads as unknown as ServiceHandlers<typeof NewsletterUiService.method, OwnerCall<Env>>,
  ),
  pages: (env) => shellAssets(env.ASSETS, env.SHELL),
});

async function pageServed({ ASSETS, PUBLIC_HOST }: Env): Promise<boolean> {
  if (!PUBLIC_HOST) return false;
  const page = await ASSETS.fetch(new Request(`https://${PUBLIC_HOST}/`));
  await page.body?.cancel();
  return page.status === 200 && (page.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html');
}

export const Ops = opsEntrypoint<Env>({
  status: statelessStatus('newsletter-console', SIGNALS, {
    access_not_configured: service.accessProblems,
    ui_unavailable: pageServed,
    upstream_not_configured: (env) => upstreamOrigin(env.NEWSLETTER_ORIGIN) !== null,
  }),
});

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;
