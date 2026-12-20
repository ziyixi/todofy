/** Browser Run transport and bounded page capture; the official client handles the browser protocol, and every
 * navigation reaches the existing hop gate. Tests inject a synthetic launcher.
 */
import puppeteer, { type Browser, type HTTPRequest, type HTTPResponse } from '@cloudflare/puppeteer';
import type { SourceConfig } from './config.ts';
import { CAPTURE_SCREENSHOT_MAX, extractCapture, type CaptureDocument } from './evidence-extract.ts';
import type { HopGate, HopRefusal, TransportFailure } from './fetcher.ts';
import { BROWSER_DAILY_MS, BROWSER_RESERVE_MS, MAX_REDIRECTS, USER_AGENT } from './limits.ts';
import { checkUri } from './url-policy.ts';

export interface RenderRequest {
  readonly url: string;
  readonly locale: string;
  readonly timeoutMs: number;
  readonly allowHttp?: boolean;
  readonly source?: SourceConfig;
  readonly gate?: HopGate;
}

export type RenderResult =
  | {
      readonly kind: 'rendered';
      readonly status: number;
      readonly html: Uint8Array;
      readonly browserMs: number;
      readonly finalUrl: string | null;
      readonly evidence?: CaptureDocument;
      readonly headers?: Headers;
      readonly redirects?: number;
    }
  | { readonly kind: 'quota' }
  | { readonly kind: 'refused'; readonly refusal: HopRefusal; readonly browserMs: number }
  | { readonly kind: 'failed'; readonly failure: TransportFailure; readonly browserMs: number; readonly error?: Error };

export interface BrowserRenderer {
  render(request: RenderRequest): Promise<RenderResult>;
}

export type BrowserLauncher = (binding: Fetcher) => Promise<Pick<Browser, 'newPage' | 'close'>>;
const VIEWPORT = { width: 1280, height: 960, deviceScaleFactor: 1 };

/** Only baseline/progressive JPEGs from our fixed viewport are accepted; no decoding or image library is needed. */
export function jpegDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } | null {
  if (
    bytes.length < 12 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[bytes.length - 2] !== 0xff ||
    bytes[bytes.length - 1] !== 0xd9
  )
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0xda) return null;
    const size = view.getUint16(at + 2);
    if (size < 2 || at + 2 + size > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc2) {
      if (size < 8) return null;
      const height = view.getUint16(at + 5);
      const width = view.getUint16(at + 7);
      return Math.min(width, height) > 0 && width <= VIEWPORT.width && height <= VIEWPORT.height
        ? { width, height }
        : null;
    }
    at += 2 + size;
  }
  return null;
}

type RenderBrowser = Pick<Browser, 'newPage' | 'close'>;
type RenderPage = Awaited<ReturnType<RenderBrowser['newPage']>>;

/** One render while it runs: the request, what Watch's policy decided, and the navigations the hop gate holds. */
interface RenderSession {
  readonly request: RenderRequest;
  readonly gate: HopGate;
  /** Main-frame navigations the gate admitted and holds until their answer. */
  readonly active: Map<HTTPRequest, URL>;
  /** Interceptions still deciding. */
  readonly pending: Set<Promise<void>>;
  browser: RenderBrowser | null;
  timedOut: boolean;
  stopped: boolean;
  quota: boolean;
  navigation: URL | null;
  navigations: number;
  refusal: HopRefusal | null;
  failure: TransportFailure | null;
  gateError: Error | null;
  /** Browser time the binding reported. */
  reportedMs: number;
  /** The browser time to charge: at least the reserve, the reported time and the wall time so far. */
  cost(): number;
}

function newSession(request: RenderRequest, gate: HopGate, now: () => number): RenderSession {
  const started = now();
  const session: RenderSession = {
    request,
    gate,
    active: new Map(),
    pending: new Set(),
    browser: null,
    timedOut: false,
    stopped: false,
    quota: false,
    navigation: null,
    navigations: 0,
    refusal: null,
    failure: null,
    gateError: null,
    reportedMs: 0,
    cost: () => Math.max(BROWSER_RESERVE_MS, session.reportedMs, Math.ceil(now() - started)),
  };
  return session;
}

/** The Browser Run binding, counting the browser time it reports and noticing its quota answer. */
function meteredBinding(binding: Fetcher, session: RenderSession): Fetcher {
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await binding.fetch(input, init);
      session.quota ||= response.status === 429;
      const used = Number(response.headers.get('x-browser-ms-used') ?? '');
      if (Number.isFinite(used) && used > 0) session.reportedMs += used;
      return response;
    },
  } as Fetcher;
}

/** Reports a held navigation's answer to the gate; a gate that throws stops the render. */
function release(session: RenderSession, url: URL, status: number, headers: Headers | null): void {
  try {
    session.gate.leave(url, status, headers);
  } catch (error) {
    session.gateError = error instanceof Error ? error : new Error('browser_gate_failed');
    session.stopped = true;
  }
}

/** Releases the navigation `req` holds, if any, with its response (null: none). */
function leave(session: RenderSession, req: HTTPRequest, response: HTTPResponse | null): void {
  const url = session.active.get(req);
  if (url === undefined) return;
  session.active.delete(req);
  release(session, url, response?.status() ?? 0, response === null ? null : new Headers(response.headers()));
}

/** A main-frame navigation to `url` through the hop gate: whether it may go on (held until its answer). */
async function enterNavigation(session: RenderSession, req: HTTPRequest, url: URL): Promise<boolean> {
  if (session.navigations > MAX_REDIRECTS) {
    session.failure = 'REDIRECT_REFUSED';
    await req.abort('blockedbyclient');
    return false;
  }
  let denied: HopRefusal | null;
  try {
    denied = await session.gate.enter(url, session.navigations, session.navigation);
  } catch (error) {
    session.gateError = error instanceof Error ? error : new Error('browser_gate_failed');
    session.stopped = true;
    await req.abort('failed');
    return false;
  }
  if (denied) {
    session.refusal = denied;
    await req.abort('blockedbyclient');
    return false;
  }
  if (session.stopped) {
    release(session, url, 0, null);
    await req.abort('blockedbyclient');
    return false;
  }
  session.active.set(req, url);
  session.navigation = url;
  session.navigations++;
  return true;
}

/** Watch's policy for one request of the page: inline data passes; a network request needs a URL the policy allows. */
async function intercept(session: RenderSession, page: RenderPage, req: HTTPRequest): Promise<void> {
  const resourceUrl = req.url();
  // Inline images/fonts and page-created blobs make no network request.
  if (
    !session.stopped &&
    !req.isNavigationRequest() &&
    (resourceUrl.startsWith('data:') || resourceUrl.startsWith('blob:'))
  ) {
    await req.continue();
    return;
  }
  const url = checkUri(resourceUrl, { allowHttp: session.request.allowHttp === true });
  const main = req.isNavigationRequest() && req.frame() === page.mainFrame();
  if (session.stopped || url === null) {
    if (main && url === null) session.failure = 'REDIRECT_REFUSED';
    await req.abort('blockedbyclient');
    return;
  }
  if (main && !(await enterNavigation(session, req, url))) return;
  await req.continue();
}

/** A page with Watch's viewport, headers and request policy. */
async function openPage(session: RenderSession, browser: RenderBrowser): Promise<RenderPage> {
  const page = await browser.newPage();
  await page.setViewport(VIEWPORT);
  await page.setExtraHTTPHeaders({ 'Accept-Language': session.request.locale });
  await page.setUserAgent({ userAgent: USER_AGENT });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const task = intercept(session, page, req).catch(async () => {
      session.failure ??= 'NETWORK_ERROR';
      await req.abort('failed').catch(() => undefined);
    });
    session.pending.add(task);
    void task.finally(() => {
      session.pending.delete(task);
    });
  });
  page.on('response', (response) => {
    leave(session, response.request(), response);
  });
  page.on('requestfailed', (req) => {
    leave(session, req, null);
  });
  return page;
}

/** `evidence` with the page's viewport screenshot, or the reason it has none. */
async function withScreenshot(page: RenderPage, evidence: CaptureDocument): Promise<CaptureDocument> {
  try {
    const bytes = new Uint8Array(
      await page.screenshot({ type: 'jpeg', quality: 65, fullPage: false, captureBeyondViewport: false }),
    );
    const dimensions = bytes.length <= CAPTURE_SCREENSHOT_MAX ? jpegDimensions(bytes) : null;
    return dimensions === null
      ? {
          ...evidence,
          errors: [...evidence.errors, bytes.length > CAPTURE_SCREENSHOT_MAX ? 'too_large' : 'screenshot_failed'],
        }
      : { ...evidence, screenshot: { bytes, ...dimensions, mimeType: 'image/jpeg' } };
  } catch {
    return { ...evidence, errors: [...evidence.errors, 'screenshot_failed'] };
  }
}

/** The loaded page's bounded HTML, its evidence and a viewport screenshot. */
async function capture(
  session: RenderSession,
  page: RenderPage,
  response: HTTPResponse | null,
  finalUrl: string,
  maxBytes: number,
): Promise<RenderResult> {
  // The string is bounded in the remote browser before it crosses the CDP connection.
  const content: unknown = await page.evaluate(
    `(() => { const html = document.documentElement.outerHTML; return new TextEncoder().encode(html).length <= ${String(maxBytes)} ? html : null; })()`,
  );
  if (typeof content !== 'string') return { kind: 'failed', failure: 'TOO_LARGE', browserMs: session.cost() };
  const html = new TextEncoder().encode(content);
  if (html.byteLength > maxBytes) return { kind: 'failed', failure: 'TOO_LARGE', browserMs: session.cost() };
  const source = session.request.source;
  const extracted = await extractCapture({
    body: html,
    contentType: 'text/html; charset=utf-8',
    finalUrl,
    ...(source ? { source } : {}),
  });
  const evidence = await withScreenshot(page, {
    ...extracted,
    metadata: [...extracted.metadata, { name: 'screenshot_scope', content: 'viewport:1280x960' }],
  });
  return {
    kind: 'rendered',
    status: response?.status() ?? 0,
    html,
    browserMs: session.cost(),
    finalUrl,
    evidence,
    headers: response === null ? new Headers() : new Headers(response.headers()),
    redirects: Math.max(0, session.navigations - 1),
  };
}

/** Launches the browser, loads the request's URL under the policy and captures it, unless the policy ended it. */
async function renderPage(
  session: RenderSession,
  launch: BrowserLauncher,
  binding: Fetcher,
  maxBytes: number,
): Promise<RenderResult> {
  session.browser = await launch(meteredBinding(binding, session));
  if (session.stopped) {
    await session.browser.close();
    throw new Error('capture_stopped');
  }
  const page = await openPage(session, session.browser);
  let response: HTTPResponse | null;
  try {
    response = await page.goto(session.request.url, { waitUntil: 'networkidle2', timeout: session.request.timeoutMs });
  } catch (error) {
    if (session.gateError !== null) throw session.gateError;
    if (session.refusal !== null) return { kind: 'refused', refusal: session.refusal, browserMs: session.cost() };
    if (session.failure !== null) return { kind: 'failed', failure: session.failure, browserMs: session.cost() };
    throw error;
  }
  await Promise.allSettled([...session.pending]);
  if (session.gateError !== null) throw session.gateError;
  if (session.refusal !== null) return { kind: 'refused', refusal: session.refusal, browserMs: session.cost() };
  const finalUrl = page.url();
  const checkedFinalUrl = checkUri(finalUrl, { allowHttp: session.request.allowHttp === true });
  const admitted = session.navigation;
  if (
    session.failure !== null ||
    admitted === null ||
    checkedFinalUrl === null ||
    checkedFinalUrl.href !== admitted.href
  )
    return { kind: 'failed', failure: session.failure ?? 'REDIRECT_REFUSED', browserMs: session.cost() };
  return capture(session, page, response, finalUrl, maxBytes);
}

/** Closes the browser; CDP's default protocol timeout is longer than a check, so cleanup must not extend it by minutes. */
async function closeBrowser(browser: RenderBrowser, timeoutMs: number): Promise<void> {
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      browser.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        closeTimer = setTimeout(resolve, Math.min(1000, timeoutMs));
      }),
    ]);
  } finally {
    clearTimeout(closeTimer);
  }
}

/** Official Puppeteer handles CDP; this adapter only applies Watch's request policy and captures bounded evidence. */
export function puppeteerRenderer(
  binding: Fetcher,
  maxBytes: number,
  launch: BrowserLauncher = (endpoint) => puppeteer.launch(endpoint),
  now: () => number = Date.now,
): BrowserRenderer {
  return {
    async render(request) {
      const gate = request.gate;
      if (gate === undefined || checkUri(request.url, { allowHttp: request.allowHttp === true }) === null)
        return { kind: 'failed', failure: 'REDIRECT_REFUSED', browserMs: 0 };
      const session = newSession(request, gate, now);
      let outcome: RenderResult;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        outcome = await Promise.race([
          renderPage(session, launch, binding, maxBytes),
          new Promise<RenderResult>((resolve) => {
            timer = setTimeout(() => {
              session.timedOut = true;
              session.stopped = true;
              resolve({ kind: 'failed', failure: 'TIMEOUT', browserMs: session.cost() });
            }, request.timeoutMs);
          }),
        ]);
      } catch (error) {
        session.timedOut ||= error instanceof Error && error.name === 'TimeoutError';
        outcome = session.quota
          ? { kind: 'quota' }
          : {
              kind: 'failed',
              failure: session.timedOut ? 'TIMEOUT' : (session.failure ?? 'NETWORK_ERROR'),
              browserMs: session.cost(),
            };
      } finally {
        session.stopped = true;
        clearTimeout(timer);
        for (const [req] of session.active) leave(session, req, null);
        if (session.browser !== null) await closeBrowser(session.browser, request.timeoutMs);
      }
      if (session.gateError !== null)
        return { kind: 'failed', failure: 'NETWORK_ERROR', browserMs: session.cost(), error: session.gateError };
      return outcome.kind === 'quota' ? outcome : { ...outcome, browserMs: session.cost() };
    },
  };
}

/** Whether today's ledger allows one more render. */
export function browserAllowed(ledger: { readonly browser_ms: number; readonly browser_exhausted: number }): boolean {
  return ledger.browser_exhausted === 0 && ledger.browser_ms + BROWSER_RESERVE_MS <= BROWSER_DAILY_MS;
}
