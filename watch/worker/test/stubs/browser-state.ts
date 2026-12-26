/**
 * The Worker "watch" of the workerd browser suite (../runtime/harness.ts with `browser: true`): src/index.ts with a
 * WatchState whose Browser Run client is the production puppeteerRenderer on a synthetic launcher. The fake BROWSER
 * binding answers each render's page, its final URL, the browser time it reports or a 429; the launcher plays that
 * through the renderer's own request interception, so every navigation passes Watch's gate. No browser runs: what the
 * program inside the page would answer comes with the page (./fake-page.ts).
 */
import type { Browser, HTTPRequest, HTTPResponse, Page } from '@cloudflare/puppeteer';
import { puppeteerRenderer, type BrowserLauncher, type BrowserRenderer } from '../../src/browser.ts';
import { FETCH_MAX_BYTES } from '../../src/limits.ts';
import { WatchState as ProductionState } from '../../src/state.ts';
import program from '../../page/page.txt';
import { FakePage, type FakeParts } from './fake-page.ts';

export { default, Ops, WatchApi } from '../../src/index.ts';

const VIEWPORT_JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 3, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0, 0xff, 0xd9,
]);

/** One session: `goto` asks the metered binding for the page, then navigates to it (and to its final URL, if moved). */
const launch: BrowserLauncher = (metered) => {
  const listeners = new Map<string, (value: unknown) => void>();
  const frame = {};
  let html = '';
  let type = 'text/html';
  let parts = new FakePage({}, '');
  let current = '';
  const navigate = async (target: string, status: number): Promise<HTTPResponse | null> => {
    let decide: (allowed: boolean) => void = () => undefined;
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve;
    });
    const request = {
      url: () => target,
      isNavigationRequest: () => true,
      frame: () => frame,
      continue: () => {
        decide(true);
        return Promise.resolve();
      },
      abort: () => {
        decide(false);
        return Promise.resolve();
      },
    } as unknown as HTTPRequest;
    listeners.get('request')?.(request);
    if (!(await decision)) {
      listeners.get('requestfailed')?.(request);
      return null;
    }
    const response = {
      request: () => request,
      status: () => status,
      headers: () => ({ 'content-type': type }),
      buffer: () => Promise.resolve(new TextEncoder().encode(html)),
    } as unknown as HTTPResponse;
    listeners.get('response')?.(response);
    current = target;
    return response;
  };
  const page = {
    setViewport: () => Promise.resolve(),
    setExtraHTTPHeaders: () => Promise.resolve(),
    setUserAgent: () => Promise.resolve(),
    setRequestInterception: () => Promise.resolve(),
    emulateMediaFeatures: () => Promise.resolve(),
    waitForNetworkIdle: () => Promise.resolve(),
    createCDPSession: () => Promise.resolve(parts),
    on: (event: string, listener: (value: unknown) => void) => {
      listeners.set(event, listener);
    },
    mainFrame: () => frame,
    async goto(url: string) {
      const answer = await metered.fetch('https://browser.invalid/session', {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      if (answer.status === 429) throw new Error('synthetic_quota');
      html = await answer.text();
      const described = JSON.parse(decodeURIComponent(answer.headers.get('x-page-parts') ?? '{}')) as FakeParts;
      type = described.type ?? type;
      parts = new FakePage(described, html);
      const status = Number(answer.headers.get('x-page-status') ?? '200');
      const moved = answer.headers.get('x-final-url');
      const first = await navigate(url, moved === null ? status : 302);
      const response = moved === null || first === null ? first : await navigate(moved, status);
      if (response === null) throw new Error('synthetic_navigation_blocked');
      if (described.saved === true) throw new Error(`net::ERR_ABORTED at ${url}`);
      return response;
    },
    url: () => current,
    evaluate: () => Promise.resolve(html),
    screenshot: (options: { clip?: unknown }) =>
      Promise.resolve(options.clip === undefined ? VIEWPORT_JPEG : parts.picture()),
  } as unknown as Page;
  return Promise.resolve({
    newPage: () => Promise.resolve(page),
    close: () => Promise.resolve(),
  } as unknown as Browser);
};

export class WatchState extends ProductionState {
  /** Two simultaneous passes in a fresh test object. The first alarm write fails before the second one starts. */
  async failingPasses(now: number) {
    const { storage } = this.ctx;
    storage.sql.exec('DROP TABLE ledger');
    const order: string[] = [];
    const arm = storage.setAlarm.bind(storage);
    let first = true;
    Object.defineProperty(storage, 'setAlarm', {
      configurable: true,
      async value(at: number) {
        if (first) {
          first = false;
          order.push('begin');
          await Promise.resolve();
          order.push('reject');
          throw new Error('synthetic alarm failure');
        }
        order.push('retry');
        await arm(at);
      },
    });
    try {
      const results = await Promise.allSettled([this.step(now), this.step(now + 1000)]);
      return { order, states: results.map((result) => result.status), at: await this.alarmAt() };
    } finally {
      Reflect.deleteProperty(storage, 'setAlarm');
    }
  }

  async lateAlarm(at: number): Promise<void> {
    await this.ctx.storage.setAlarm(at);
  }

  protected override browser(): BrowserRenderer | null {
    return this.env.BROWSER === undefined
      ? null
      : puppeteerRenderer(this.env.BROWSER, { maxBytes: FETCH_MAX_BYTES, program, launch });
  }
}
