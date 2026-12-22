/**
 * Mail Hero's front door: the owner's page and mailhero.ui.v2 on the shared kit (@ziyixi/worker-kit owner-service, which
 * checks the login, Origin and CSRF). Beside the proto it answers two downloads, which stream bytes
 * (mail_hero_ui_service.proto says why), and the backup API of another program, which brings its own credential.
 */
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import type { FetchTarget, RouteContext, Routed } from '@ziyixi/worker-kit';
import { MailHeroUiService } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { objectApi, ownerApi, ownerService } from '@ziyixi/worker-kit/owner-service';
import { downloadMessage } from './api-messages.ts';
import { API_PREFIX, fromHttpError, handlers, mhError, REASONS, refusal } from './api-v2.ts';
import { answerBackup } from './backup.ts';
import { withDependencies } from './dependencies.ts';
import { HttpError } from './security.ts';
import type { Env } from './types.ts';

const DOWNLOAD = /^\/api\/v2\/messages\/([^/]+)\/(?:raw|attachments\/([^/]+))$/;
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** The page shows a mail's own HTML in a sandboxed frame without a network, and its inline styles. */
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self' about:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** One path segment, or null when it is not valid percent-encoding. */
function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** The raw message, or one attachment of it. */
async function download({ request, env, url, fail, methodNotAllowed }: RouteContext<Env>): Promise<Routed | undefined> {
  const match = DOWNLOAD.exec(url.pathname);
  if (match === null) return undefined;
  if (request.method !== 'GET') return methodNotAllowed('GET');
  const id = decoded(match[1] ?? '')?.toLowerCase() ?? '';
  const part = match[2] === undefined ? undefined : decoded(match[2]);
  if (!MESSAGE_ID.test(id) || part === null || url.search !== '') return fail(mhError('BAD_REQUEST'));
  try {
    return { response: await downloadMessage(env, id, part) };
  } catch (error) {
    return fail(error instanceof HttpError ? fromHttpError(error, true) : (refusal(error) ?? mhError('INTERNAL')));
  }
}

const API = { domain: 'mail-hero.ziyixi.science', prefix: API_PREFIX, reasons: REASONS };
const UI = ownerApi<ShapeOf<typeof MailHeroUiService>, Env>(MailHeroUiService, handlers, {
  ready: ({ env, request }) => {
    if (env.MAINTENANCE_MODE === 'true' && request.method !== 'GET') throw mhError('MAINTENANCE');
  },
  refusal,
});
const answerApi = objectApi<Env>(API, UI);

/** What the page does, for another Worker of the account, whose binding says what it opens: the entry programs call. */
export const MailHeroUiApi = apiEntrypoint<Env>({
  ...API,
  object: (env) => ({ fetch: (request: Request) => answerApi(request, withDependencies(env)) }),
  owner: (context) => download({ ...context, env: withDependencies(context.env) }),
});

const service = ownerService<Env>({
  ...API,
  app: 'mail-hero',
  csp: CSP,
  api: UI,
  machine: answerBackup,
  owner: download,
  pages: (env): FetchTarget => shellAssets(env.ASSETS, env.SHELL),
});

/** The Worker's fetch; its bindings are limited here once, for everything a request does. */
export const fetchHandler = (request: Request, env: Env): Promise<Response> =>
  service.fetch(request, withDependencies(env));
