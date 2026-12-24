/**
 * Worker "piano" (../../docs/design.md): the owner's scores, and what they wrote and practised on them, for a page that
 * keeps a copy of everything on each device and plays on without a network. PianoState, the one SQLite Durable Object,
 * holds the shelf and answers the owner's API behind the login (@ziyixi/worker-kit owner-service); the files pass between
 * a request and a bucket (files.ts).
 *
 * `PianoApi` is what the page does, for another Worker of the account: the entry programs call (../../programs).
 * `Ops` is Home's view of the app: its own configuration, how many pieces there are and the backup, never a title.
 */
import '@ziyixi/tracing/worker';
import { STRICT_CSP } from '@ziyixi/edge-auth';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { ownerService } from '@ziyixi/worker-kit/owner-service';
import { pianoState, type Env } from './env.ts';
import { ownerFiles, pieceFiles } from './files.ts';
import { appStatus } from './ops-status.ts';
import { API } from './reasons.ts';

/** The strict policy, and what the page needs besides: more sources for a directive, or a directive of its own. */
const CSP = [
  // pdf.js unpacks some pictures of a PDF with WebAssembly of its own.
  ["script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'"],
  // The pages it draws, and the pictures of a score made of photographs.
  ["img-src 'self' data:", "img-src 'self' data: blob:"],
].reduce((policy, [strict = '', wider = '']) => policy.replace(strict, wider), STRICT_CSP);

const service = ownerService<Env>({
  ...API,
  app: 'piano',
  api: { object: pianoState },
  owner: ownerFiles,
  pages: (env) => shellAssets(env.ASSETS, env.SHELL),
  // The service worker, pdf.js's worker and the manifest are files of the page.
  csp: `${CSP}; worker-src 'self'; manifest-src 'self'`,
});

export const PianoApi = apiEntrypoint<Env>({ ...API, object: pianoState, owner: pieceFiles });

export const Ops = opsEntrypoint<Env>({
  status: async (env) => {
    const facts = { accessProblems: service.accessProblems(env), host: env.PUBLIC_HOST ?? null };
    return appStatus({ ...(await pianoState(env).report()), ...facts }, Date.now());
  },
});

export { PianoState } from './state.ts';

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;
