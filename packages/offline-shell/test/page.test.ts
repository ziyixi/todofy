// @vitest-environment jsdom
/** The page's half, with a stand-in of the browser's service workers. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEEP_LATER_MS, LOOK_EVERY_MS, TAKE_OVER_MS, loginAddress, startOffline } from '../src/index.ts';

class FakeWorker extends EventTarget {
  state: string;
  readonly said: { type: string; files: readonly string[] | undefined; ports: MessagePort[] }[] = [];

  constructor(state: string) {
    super();
    this.state = state;
  }

  postMessage({ type, files }: { type: string; files?: readonly string[] }, ports: MessagePort[]): void {
    this.said.push({ type, files, ports });
  }

  become(state: string): void {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  active: FakeWorker | null = null;
  readonly update = vi.fn(() => Promise.resolve());

  /** The browser found a new version and kept its files. */
  find(): FakeWorker {
    const worker = new FakeWorker('installing');
    this.installing = worker;
    this.dispatchEvent(new Event('updatefound'));
    this.installing = null;
    this.waiting = worker;
    worker.become('installed');
    return worker;
  }
}

class FakeContainer extends EventTarget {
  readonly registration = new FakeRegistration();
  /** The worker was registered by an earlier page. */
  known = false;
  readonly register = vi.fn<(script: string, options: object) => Promise<unknown>>(() =>
    Promise.resolve(this.registration),
  );
  ready: Promise<unknown> = Promise.resolve(this.registration);
  getRegistration(): Promise<unknown> {
    return Promise.resolve(this.known ? this.registration : undefined);
  }
}

let workers: FakeContainer;

/** Lets everything that waits for a promise run. */
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

function show(state: 'visible' | 'hidden'): void {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  workers = new FakeContainer();
  workers.registration.active = new FakeWorker('activated');
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: workers });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, 'serviceWorker');
  vi.useRealTimers();
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

describe('startOffline', () => {
  it('registers the worker of the whole site and says when the page would start offline', async () => {
    const onReady = vi.fn();
    const onUpdate = vi.fn();
    startOffline({ onReady, onUpdate });
    await settle();
    expect(workers.register.mock.calls).toEqual([['/sw.js', { scope: '/', updateViaCache: 'none' }]]);
    expect(onReady).toHaveBeenCalledOnce();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('registers the worker of a page under a path for that path alone', async () => {
    startOffline({ base: '/_/' });
    await settle();
    expect(workers.register.mock.calls).toEqual([['/_/sw.js', { scope: '/_/', updateViaCache: 'none' }]]);
  });

  it('does not wait for a look for a newer version that hangs, and offers what it finds', async () => {
    const onReady = vi.fn();
    const onUpdate = vi.fn();
    workers.known = true;
    // As browsers do while they read the worker or its files.
    workers.register.mockReturnValue(new Promise(() => undefined));
    const coming = new FakeWorker('installing');
    workers.registration.installing = coming;
    startOffline({ onReady, onUpdate });
    await settle();
    expect(onReady).toHaveBeenCalledOnce();
    expect(onUpdate).not.toHaveBeenCalled();
    coming.become('installed');
    expect(onUpdate).toHaveBeenCalledOnce();
  });

  it('waits for the page to load', async () => {
    const state = vi.spyOn(document, 'readyState', 'get').mockReturnValue('interactive');
    startOffline();
    await settle();
    expect(workers.register).not.toHaveBeenCalled();
    state.mockReturnValue('complete');
    window.dispatchEvent(new Event('load'));
    await settle();
    expect(workers.register).toHaveBeenCalledOnce();
  });

  it('says nothing without service workers, or when one cannot be registered or is blocked', async () => {
    const said = vi.fn();
    const failed = vi.fn();
    process.on('unhandledRejection', failed);
    const options = { onReady: said, onUpdate: said };
    workers.register.mockRejectedValueOnce(new Error('The operation is insecure.'));
    startOffline(options);
    workers.register.mockResolvedValueOnce(undefined);
    startOffline(options);
    await settle();
    Reflect.deleteProperty(navigator, 'serviceWorker');
    const offline = startOffline(options);
    expect(await offline.keepLater()).toBe(false);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off('unhandledRejection', failed);
    expect(said).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });

  it('takes the login out of the address, and nothing else', () => {
    history.replaceState({ kept: 1 }, '', '/?piece=3&login=1#bar-4');
    startOffline();
    expect(location.href).toBe(`${location.origin}/?piece=3#bar-4`);
    expect(history.state).toEqual({ kept: 1 });
    expect(loginAddress()).toBe(`${location.origin}/?piece=3&login=1#bar-4`);
  });
});

describe('a newer version', () => {
  it('is offered once, and the page loads again once when it has taken over', async () => {
    const onUpdate = vi.fn();
    const reload = vi.fn();
    const offline = startOffline({ onUpdate, reload });
    await settle();
    const next = workers.registration.find();
    next.become('installed');
    expect(onUpdate).toHaveBeenCalledOnce();
    offline.apply();
    offline.apply();
    expect(next.said.map(({ type }) => type)).toEqual(['offline-shell:take-over']);
    // What the running one still reads would hold the newer one up.
    expect(workers.registration.active?.said.at(-1)?.type).toBe('offline-shell:make-way');
    expect(reload).not.toHaveBeenCalled();
    workers.dispatchEvent(new Event('controllerchange'));
    workers.dispatchEvent(new Event('controllerchange'));
    vi.advanceTimersByTime(TAKE_OVER_MS);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('that waited since the last visit is offered too, and the one after it again', async () => {
    const onUpdate = vi.fn();
    workers.registration.waiting = new FakeWorker('installed');
    startOffline({ onUpdate });
    await settle();
    expect(onUpdate).toHaveBeenCalledOnce();
    workers.registration.find();
    expect(onUpdate).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    'whose page the network gave already is not said to one that looks at once: %s',
    async (own) => {
      const script = document.createElement('script');
      script.setAttribute('src', '/assets/app-2.js');
      document.head.append(script);
      const onUpdate = vi.fn();
      startOffline({ onUpdate, lookNow: true });
      await settle();
      const next = workers.registration.find();
      vi.useRealTimers();
      expect(next.said.map(({ type, files }) => [type, files])).toEqual([
        ['offline-shell:is-page', ['/assets/app-2.js']],
      ]);
      next.said[0]?.ports[0]?.postMessage(own);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onUpdate).toHaveBeenCalledTimes(own ? 0 : 1);
      script.remove();
    },
  );

  it('is not the first version of all', async () => {
    const onUpdate = vi.fn();
    workers.registration.active = null;
    startOffline({ onUpdate });
    await settle();
    workers.registration.find();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('that another window went over to is offered, and leaves the page alone until the app asks', async () => {
    const onUpdate = vi.fn();
    const reload = vi.fn();
    const offline = startOffline({ onUpdate, reload });
    await settle();
    // It took over before this page saw it waiting.
    const next = new FakeWorker('activated');
    workers.registration.active = next;
    workers.dispatchEvent(new Event('controllerchange'));
    vi.useRealTimers();
    expect(next.said.map(({ type }) => type)).toEqual(['offline-shell:left-behind']);
    next.said[0]?.ports[0]?.postMessage(true);
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledOnce());
    expect(reload).not.toHaveBeenCalled();
    offline.apply();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('that does not take over does not hold the page', async () => {
    const reload = vi.fn();
    const offline = startOffline({ reload });
    await settle();
    workers.registration.find();
    offline.apply();
    vi.advanceTimersByTime(TAKE_OVER_MS);
    workers.dispatchEvent(new Event('controllerchange'));
    expect(reload).toHaveBeenCalledOnce();
  });

  it('is looked for at once when the app asks for that', async () => {
    const onLookFailed = vi.fn();
    startOffline({ lookNow: true, onLookFailed });
    await settle();
    expect(workers.registration.update).toHaveBeenCalledOnce();
    expect(onLookFailed).not.toHaveBeenCalled();
  });

  it('is not found without a login, and the app is told', async () => {
    workers.registration.update.mockRejectedValue(new Error('no login'));
    const onLookFailed = vi.fn();
    startOffline({ lookNow: true, onLookFailed });
    startOffline({ lookNow: true });
    await settle();
    expect(onLookFailed).toHaveBeenCalledOnce();
  });

  it('is looked for when the page is shown again, at most once an hour and not without a network', async () => {
    const { update } = workers.registration;
    update.mockRejectedValue(new Error('no login'));
    startOffline();
    await settle();
    show('visible');
    expect(update).not.toHaveBeenCalled();
    vi.advanceTimersByTime(LOOK_EVERY_MS);
    show('hidden');
    expect(update).not.toHaveBeenCalled();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    show('visible');
    expect(update).not.toHaveBeenCalled();
    online.mockReturnValue(true);
    show('visible');
    show('visible');
    expect(update).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(LOOK_EVERY_MS);
    show('visible');
    expect(update).toHaveBeenCalledTimes(2);
  });
});

describe('keepLater', () => {
  it('passes on what the worker answers', async () => {
    const offline = startOffline();
    await settle();
    vi.useRealTimers();
    // What the page asked by itself when it started.
    workers.registration.active?.said.splice(0);
    for (const whole of [true, false]) {
      const kept = offline.keepLater();
      await vi.waitFor(() => expect(workers.registration.active?.said).toHaveLength(1));
      const [said] = workers.registration.active?.said.splice(0) ?? [];
      expect(said?.type).toBe('offline-shell:keep-later');
      said?.ports[0]?.postMessage(whole);
      expect(await kept).toBe(whole);
    }
  });

  it('gives up on a worker that never answers, and has none to ask before the first version runs', async () => {
    const offline = startOffline();
    await settle();
    const kept = offline.keepLater();
    await vi.advanceTimersByTimeAsync(KEEP_LATER_MS);
    expect(await kept).toBe(false);
    workers.registration.active = null;
    expect(await offline.keepLater()).toBe(false);
  });
});
