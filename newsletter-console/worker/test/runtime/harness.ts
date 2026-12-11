/**
 * workerd harness: bundles src/index.ts with esbuild and runs it in Miniflare as the Worker "newsletter-console" with a
 * fake ASSETS binding and an outbound handler that serves a synthetic Access issuer's keys and a fake Newsletter at
 * the configured origin, and refuses everything else. The fake answers in workerd's own outbound handler, not over a
 * loopback TCP server, whose large bodies GitHub's runners throttle. No dev bypass: every request is authenticated as
 * in production. All data is synthetic; nothing leaves the process.
 */
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { Response as MiniflareResponse } from 'miniflare';
import { resolve } from 'node:path';
import { workerBundler } from '../../../../tools/worker-test/worker-test.mts';

export const HOST = 'news.example.test';
export const ISSUER = 'https://synthetic.cloudflareaccess.com';
export const AUDIENCE = 'a'.repeat(64);
export const UPSTREAM = 'https://runtime.example.test';
export const PAGE = '<!doctype html><title>Newsletter</title>';

/** A request that left the Worker. */
export interface Outbound {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface HarnessOptions {
  /** The fake Newsletter: answers every request to UPSTREAM (default: 503). */
  readonly newsletter?: (request: Request) => Response | Promise<Response>;
  /** workerd's inspector (0: a free port), for the CPU meter. */
  readonly inspectorPort?: number;
  /** Changes to the deployed variables; null leaves one out. */
  readonly vars?: Readonly<Record<string, string | null>>;
  /** The static assets (default: the page). */
  readonly assets?: (request: Request) => Response | Promise<Response>;
}

export interface Harness {
  readonly mf: Miniflare;
  /** Requests that left the Worker, in order. */
  readonly outbound: Outbound[];
  fetch(path: string, init?: { method?: string; headers?: Record<string, string> }): Promise<MiniflareResponse>;
  /** Home's view through the `Ops` entrypoint: status(), or setGuard() (which refuses), as JSON. */
  ops(method: 'status' | 'setGuard'): Promise<{ status: number; body: unknown }>;
  dispose(): Promise<void>;
}

const workerBundle = workerBundler(build, resolve('.'), { mainFields: [], external: ['cloudflare:*', 'node:*'] });

export async function startHarness(jwks: unknown, options: HarnessOptions = {}): Promise<Harness> {
  const script = await workerBundle();
  const outbound: Outbound[] = [];
  const newsletter = options.newsletter ?? (() => new Response('down', { status: 503 }));
  const deployed: Readonly<Record<string, string | null>> = {
    PUBLIC_HOST: HOST,
    ACCESS_ISSUER: ISSUER,
    ACCESS_AUDIENCE: AUDIENCE,
    ACCESS_OWNER: 'owner@example.com',
    ACCESS_OWNER_ALIASES: ' ',
    NEWSLETTER_ORIGIN: UPSTREAM,
    ...options.vars,
  };
  const vars = Object.fromEntries(
    Object.entries(deployed).filter((entry): entry is [string, string] => entry[1] !== null),
  );
  const assets =
    options.assets ?? (() => new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      ...(options.inspectorPort === undefined ? {} : { inspectorPort: options.inspectorPort }),
      workers: [
        {
          name: 'newsletter-console',
          modules: true,
          script,
          compatibilityDate: '2026-09-29',
          compatibilityFlags: ['nodejs_compat'],
          bindings: vars,
          serviceBindings: { ASSETS: (request: Request) => assets(request) },
          outboundService: (request: Request) => {
            outbound.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers) });
            if (request.url === `${ISSUER}/cdn-cgi/access/certs`) return Response.json(jwks);
            if (request.url.startsWith(`${UPSTREAM}/`)) return newsletter(request);
            return new Response('unexpected network', { status: 503 });
          },
        },
        {
          // Home's view: GET / answers Ops.status(), GET /guard its setGuard, through the entrypoint.
          name: 'console-ops',
          modules: true,
          compatibilityDate: '2026-09-29',
          script: `export default {async fetch(request,env){try{return Response.json(await (new URL(request.url).pathname==='/guard'?env.OPS.setGuard({level:'shed'}):env.OPS.status()));}catch(error){return Response.json({error:error.message},{status:400});}}}`,
          serviceBindings: { OPS: { name: 'newsletter-console', entrypoint: 'Ops' } },
        },
      ],
    }),
  );
  await mf.ready;
  return {
    mf,
    outbound,
    fetch: (path, init = {}) => mf.dispatchFetch(`https://${HOST}${path}`, init),
    async ops(method) {
      const worker = await mf.getWorker('console-ops');
      const response = await worker.fetch(`https://console-ops.internal/${method === 'setGuard' ? 'guard' : ''}`);
      return { status: response.status, body: await response.json() };
    },
    dispose: () => mf.dispose(),
  };
}
