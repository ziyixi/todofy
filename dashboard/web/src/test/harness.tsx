import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Code, RpcError, statusBody } from '@ziyixi/proto/rpc-status';
import { expect, vi } from 'vitest';
import { App } from '../App';
import { resetViewCacheForTests } from '../api/client';
import { NOW, type Scenario } from './fixtures';
import { jobOverview } from './jobs-fixtures';
import { appRecord, backupOverview, backupStatus, opsInbox, passkeyStatus, usageHistory } from './ops-fixtures';
import { releaseHistory, systemOverview } from './overview-fixtures';
import { agreementsView, schedulesView } from './records-fixtures';
import { releasesView } from './releases-fixtures';
import { keptRequests, requestCounts, requestPage, requestWork } from './requests-fixtures';

export interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
  init: RequestInit;
}

export type Handler = (call: Call) => Response | Promise<Response>;

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

/** The google.rpc.Code of an HTTP status the Worker answers (AIP-193). */
const CODES: Readonly<Record<number, Code>> = {
  400: Code.INVALID_ARGUMENT,
  401: Code.UNAUTHENTICATED,
  403: Code.PERMISSION_DENIED,
  404: Code.NOT_FOUND,
  405: Code.UNIMPLEMENTED,
  409: Code.ABORTED,
  429: Code.RESOURCE_EXHAUSTED,
  500: Code.INTERNAL,
  503: Code.UNAVAILABLE,
};

/**
 * A google.rpc.Status answer as the Worker writes it (proto/dashboard/ui/v1/errors.proto): `code` is the ErrorInfo
 * reason in lower case (`canary_limit`), `message` the LocalizedMessage.
 */
export function apiError(
  status: number,
  code: string,
  message = '错误',
  requestId = '0123456789abcdef',
  metadata: Record<string, string> = {},
): Response {
  const error = new RpcError(CODES[status] ?? Code.UNKNOWN, code.toUpperCase(), 'synthetic', {
    httpStatus: status,
    metadata,
  });
  return json(
    statusBody(error, { domain: 'home.ziyixi.science', requestId, localized: { locale: 'zh-CN', message } }),
    status,
  );
}

/** The owner API's paths (DashboardUiService). */
export const PATHS = {
  registry: '/api/v1/registry',
  home: '/api/v1/homeView',
  flows: '/api/v1/flowsView',
  cloudflare: '/api/v1/cloudflareView',
  ops: '/api/v1/opsView',
  refreshHome: '/api/v1/homeView:refresh',
  refreshCloudflare: '/api/v1/cloudflareView:refresh',
  switchQuotaPlan: '/api/v1/cloudflareView:switchQuotaPlan',
  guard: '/api/v1/guard:override',
  canary: '/api/v1/canaries/mail-todofy:run',
  inbox: '/api/v1/opsInbox',
  items: '/api/v1/opsItems',
  passkeys: '/api/v1/passkeyStatus',
  usageHistory: '/api/v1/usageHistory',
  appRecords: '/api/v1/appRecords/',
  backupStatus: '/api/v1/backupStatus',
  backupOverview: '/api/v1/backupOverview',
  jobOverview: '/api/v1/jobOverview',
  releases: '/api/v1/releasesView',
  systemOverview: '/api/v1/systemOverview',
  releaseHistory: '/api/v1/releaseHistory',
  requestCounts: '/api/v1/requestCounts',
  requests: '/api/v1/requests',
  requestWorks: '/api/v1/requestWorks/',
  schedules: '/api/v1/schedulesView',
  agreements: '/api/v1/agreementsView',
} as const;

/** Replaces fetch with a recorder; every call must be a same-origin path of the owner API. */
export function installFetch(handler: Handler): Call[] {
  const calls: Call[] = [];
  resetViewCacheForTests();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!/^\/api\/v1\//.test(url)) throw new Error(`unexpected request to ${url}`);
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const call: Call = {
        method: init.method ?? 'GET',
        path: url,
        headers,
        body: typeof init.body === 'string' ? init.body : null,
        init,
      };
      calls.push(call);
      return handler(call);
    }),
  );
  return calls;
}

/** Freezes only Date (timers stay real so React Query and user-event work). */
export function freezeClock(at: Date = NOW): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
}

/** A scenario's answer to a GET of the registry, a view or the synthetic signing key; null for another path. */
function viewAnswer(current: Scenario, path: string): Response | null {
  if (path === PATHS.registry) return json(current.registry);
  if (path === PATHS.home) return json(current.home);
  if (path === PATHS.flows) return json(current.flows);
  if (path === PATHS.cloudflare) return json(current.cloudflare);
  if (path === PATHS.ops) return json(current.ops);
  return null;
}

/** A scenario's answer to a GET of the inbox, its list of items or one item; null for another path. */
function inboxAnswer(current: Scenario, path: string): Response | null {
  if (path === PATHS.inbox) return json(current.inbox ?? opsInbox());
  if (path === PATHS.items)
    return json({ ops_items: current.items ?? current.inbox?.needs_owner ?? [], next_page_token: '' });
  if (path.startsWith(`${PATHS.items}/`) && current.item !== undefined && path === `/api/v1/${current.item.name}`)
    return json(current.item);
  return null;
}

/** A scenario's answer to a GET of the passkeys, 用量's history, an app's record or the backups; null for another path. */
function recordAnswer(current: Scenario, path: string): Response | null {
  if (path === PATHS.passkeys) return json(current.passkeys ?? passkeyStatus());
  if (path === PATHS.usageHistory) return json(current.usageHistory ?? usageHistory());
  if (path.startsWith(PATHS.appRecords)) {
    const entry = path.slice(PATHS.appRecords.length);
    const record = current.records?.[entry];
    // null: the read fails (a 409, which the client does not retry).
    return record === null ? apiError(409, 'aborted', '读取失败') : json(record ?? appRecord(entry));
  }
  if (path === PATHS.backupStatus) return json(current.backup ?? backupStatus());
  if (path === PATHS.backupOverview)
    return current.overview === null
      ? apiError(409, 'aborted', '读取失败')
      : json(current.overview ?? backupOverview());
  if (path === PATHS.releases)
    return current.releases === null ? apiError(409, 'aborted', '读取失败') : json(current.releases ?? releasesView());
  return null;
}

/** A scenario's answer to a GET of 总览's two weeks, of the releases or of the jobs; null for another path. */
function historyAnswer(current: Scenario, path: string): Response | null {
  const answer = (given: object | null | undefined, usual: () => object) =>
    given === null ? apiError(409, 'aborted', '读取失败') : json(given ?? usual());
  if (path === PATHS.systemOverview) return answer(current.systemOverview, systemOverview);
  if (path === PATHS.releaseHistory) return answer(current.releaseHistory, releaseHistory);
  if (path === PATHS.jobOverview) return answer(current.jobs, () => jobOverview(NOW.valueOf()));
  return null;
}

/** A scenario's answer to a GET of the assistant's schedules or the owner's agreements; null for another path. */
function assistantAnswer(current: Scenario, path: string): Response | null {
  if (path === PATHS.schedules)
    return current.schedules === null
      ? apiError(409, 'aborted', '读取失败')
      : json(current.schedules ?? schedulesView(NOW.valueOf()));
  if (path === PATHS.agreements)
    return current.agreements === null
      ? apiError(409, 'aborted', '读取失败')
      : json(current.agreements ?? agreementsView(NOW.valueOf()));
  return null;
}

/** A scenario's answer to a GET of the requests or of one piece of work; null for another path. */
function requestsAnswer(current: Scenario, path: string, query: URLSearchParams): Response | null {
  if (path.startsWith(PATHS.requestWorks))
    return current.requestWork === null
      ? apiError(404, 'not_found', '没有找到')
      : json(current.requestWork ?? requestWork());
  if (path !== PATHS.requestCounts && path !== PATHS.requests) return null;
  if (current.requests === null) return apiError(409, 'aborted', '读取失败');
  const now = NOW.valueOf();
  const kept = current.requests ?? keptRequests(now);
  if (path === PATHS.requestCounts) return json(requestCounts(kept, query, now));
  return json(current.requestPage?.(query) ?? requestPage(kept, query));
}

/**
 * Serves a scenario's GETs (registry, the four views and the synthetic signing key); anything else goes to `other` (mutations, the
 * refreshes) or answers NOT_FOUND. Each view may be a function, to change between requests.
 */
export function serve(
  scenario: Scenario | ((call: Call) => Scenario),
  other: Handler = () => apiError(404, 'not_found'),
): Call[] {
  return installFetch((call) => {
    const current = typeof scenario === 'function' ? scenario(call) : scenario;
    const path = call.path.replace(/\?.*$/, '');
    if (call.method === 'GET') {
      const answer =
        viewAnswer(current, path) ??
        inboxAnswer(current, path) ??
        recordAnswer(current, path) ??
        historyAnswer(current, path) ??
        assistantAnswer(current, path) ??
        requestsAnswer(current, path, new URLSearchParams(call.path.split('?')[1]));
      if (answer !== null) return answer;
    }
    // The refreshes answer their view (a test that checks the refresh itself serves it through `other`).
    if (call.method === 'POST' && path === PATHS.refreshHome) return json(current.home);
    if (call.method === 'POST' && path === PATHS.refreshCloudflare) return json(current.cloudflare);
    if (call.method === 'POST' && path === PATHS.switchQuotaPlan) return json(current.cloudflare);
    return other(call);
  });
}

/** After `serve`: one path is answered by `handler`, the rest as before. */
export function instead(path: string, handler: Handler): Call[] {
  const before = globalThis.fetch;
  return installFetch((call) =>
    call.path.replace(/\?.*$/, '') === path ? handler(call) : before(call.path, call.init),
  );
}

/** An answer that is never there: the page stays as it is while it reads. */
export const pending = (): Promise<Response> => new Promise(() => undefined);

/** The same until `arrive`: for the first screens' views, whose next read would else wait for this one, in the next test too. */
export function later(body: () => unknown): { handler: Handler; arrive: () => void } {
  let arrive = (): void => undefined;
  const answer = new Promise<Response>((resolve) => {
    arrive = () => resolve(json(body()));
  });
  return { handler: () => answer, arrive: () => arrive() };
}

/** Answers with `first` once, and refuses every read after it (a 409, which the client does not retry). */
export function onlyOnce(first: () => unknown): Handler {
  let read = false;
  return () => {
    if (read) return apiError(409, 'aborted', '读取失败');
    read = true;
    return json(first());
  };
}

/** Renders the page at `hash` (the router reads window.location.hash). */
export function renderApp(hash = '') {
  window.history.replaceState(null, '', hash === '' ? window.location.pathname : hash);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

/** Waits until the shell has its registry and its view: what is still on its way then is the page's own read. */
export async function shellRead(): Promise<void> {
  await screen.findByText(/^构建 /);
  await waitFor(() => expect(screen.getByRole('main')).toHaveAttribute('aria-busy', 'false'));
}

/** Shows a part of a page's 明细, by its name in the row of them. */
export async function openPart(name: string | RegExp): Promise<HTMLElement> {
  const parts = await screen.findByRole('region', { name: '明细' });
  fireEvent.click(await within(parts).findByRole('button', { name }));
  return parts;
}

/** 32 synthetic bytes in base64url: a challenge or a proof. */
export const SECRET = 'BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU';

/**
 * A browser with WebAuthn whose ceremonies answer synthetic bytes (create() and get(), or a DOMException named `fail`),
 * and the owner API's passkey ceremonies answered for them: every assertion's proof is SECRET for the purpose asked.
 */
export function installAuthenticator(fail?: string) {
  const bytes = (length: number) => new Uint8Array(length).fill(5).buffer;
  const answer = (response: Record<string, ArrayBuffer | null>) => ({ type: 'public-key', rawId: bytes(16), response });
  const failing = () => Promise.reject(Object.assign(new Error('synthetic'), { name: fail }));
  const get = vi.fn(() =>
    fail === undefined
      ? Promise.resolve(
          answer({ clientDataJSON: bytes(8), authenticatorData: bytes(37), signature: bytes(70), userHandle: null }),
        )
      : failing(),
  );
  const create = vi.fn(() =>
    fail === undefined
      ? Promise.resolve(answer({ clientDataJSON: bytes(8), attestationObject: bytes(32) }))
      : failing(),
  );
  vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
  Object.defineProperty(window.navigator, 'credentials', { value: { get, create }, configurable: true });
  return { get, create };
}

/** The owner API's answers to the passkey ceremonies (StartPasskeyAssertion, VerifyPasskeyAssertion, the registration). */
export function passkeyAnswer(call: Call): Response | null {
  const options = {
    challenge: SECRET,
    rp_id: 'home.example.com',
    timeout_ms: 120_000,
    expires_at: '2026-09-29T17:03:00.000Z',
  };
  switch (call.path) {
    case '/api/v1/passkeyStatus:startPasskeyAssertion': {
      const { purpose } = JSON.parse(call.body ?? '{}') as { purpose: unknown };
      lastPurpose.value = purpose;
      return json({ options: { ...options, allow_credentials: ['BQUFBQUFBQUFBQUFBQUFBQ'] } });
    }
    case '/api/v1/passkeyStatus:verifyPasskeyAssertion':
      return json({ proof: { proof: SECRET, purpose: lastPurpose.value, expires_at: '2026-09-29T17:02:00.000Z' } });
    case '/api/v1/passkeyStatus:startPasskeyRegistration':
      return json({ options: { ...options, user_handle: 'aG9tZS1vd25lcg', exclude_credentials: [] } });
    case '/api/v1/passkeyStatus:finishPasskeyRegistration':
      return json({
        passkey: {
          name: 'passkeys/BQUFBQUFBQUFBQUFBQUFBQ',
          label: 'laptop',
          created_at: '2026-09-29T17:00:00.000Z',
          last_used_at: null,
        },
      });
    default:
      return null;
  }
}

const lastPurpose: { value: unknown } = { value: null };
