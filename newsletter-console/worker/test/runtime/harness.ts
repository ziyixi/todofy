/**
 * The console's Worker in workerd, for the CPU meter: src/index.ts bundled and run in Miniflare, with an outbound
 * handler that serves a synthetic Access issuer's keys and a fake Newsletter, and refuses everything else. The fake
 * answers in workerd's own outbound handler, not over a loopback TCP server, whose large bodies GitHub's runners
 * throttle. No dev bypass: every request is authenticated as in production. All data is synthetic; nothing leaves the
 * process.
 */
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { resolve } from 'node:path';
import { readAtOnce, workerBundler } from '../../../../tools/worker-test/worker-test.mts';

const HOST = 'news.example.test';
export const ISSUER = 'https://synthetic.cloudflareaccess.com';
export const AUDIENCE = 'a'.repeat(64);
const UPSTREAM = 'https://runtime.example.test';

export interface HarnessOptions {
  /** The fake Newsletter: answers every request to UPSTREAM (default: 503). */
  readonly newsletter?: (request: Request) => Response | Promise<Response>;
  /** workerd's inspector (0: a free port), for the CPU meter. */
  readonly inspectorPort?: number;
}

export interface Harness {
  readonly mf: Miniflare;
  fetch(path: string, init?: { method?: string; headers?: Record<string, string> }): Promise<Response>;
  dispose(): Promise<void>;
}

const workerBundle = workerBundler(build, resolve('.'), { mainFields: [], external: ['cloudflare:*', 'node:*'] });

export async function startHarness(jwks: unknown, options: HarnessOptions = {}): Promise<Harness> {
  const script = await workerBundle();
  const newsletter = options.newsletter ?? (() => new Response('down', { status: 503 }));
  const vars = {
    PUBLIC_HOST: HOST,
    ACCESS_ISSUER: ISSUER,
    ACCESS_AUDIENCE: AUDIENCE,
    ACCESS_OWNER: 'owner@example.com',
    ACCESS_OWNER_ALIASES: ' ',
    NEWSLETTER_ORIGIN: UPSTREAM,
  };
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
          compatibilityDate: '2026-12-16',
          compatibilityFlags: ['nodejs_compat'],
          bindings: vars,
          serviceBindings: { ASSETS: () => new Response('no page here', { status: 404 }) },
          outboundService: (request: Request) => {
            if (request.url === `${ISSUER}/cdn-cgi/access/certs`) return Response.json(jwks);
            if (request.url.startsWith(`${UPSTREAM}/`)) return newsletter(request);
            return new Response('unexpected network', { status: 503 });
          },
        },
      ],
    }),
  );
  await mf.ready;
  return {
    mf,
    fetch: (path, init = {}) => readAtOnce(mf.dispatchFetch(`https://${HOST}${path}`, init)),
    dispose: () => mf.dispose(),
  };
}
