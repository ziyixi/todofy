/** The iPhone build uses page visibility and a top-frame document token instead of desktop-only window APIs. */
import type { Context } from './context.ts';
import { pageOf } from './page.ts';
import { currentDenylist } from './settings.ts';
import { lastError } from './store.ts';
import { diagnosticRunId, observe, observeTabLocation, observeTabs, resultType } from './diagnostic.ts';
import { BROWSER_REPLY_TIMEOUT_MS } from './limits.ts';

function timedOut(error: unknown): boolean {
  return error instanceof Error && error.message === 'browser_reply_timeout';
}

/** Mobile callbacks and the frames' answers use this bound; a late reply cannot revive a completed caller. */
function nativeReply<T>(call: (resolve: (value: T) => void, reject: (reason: Error) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('browser_reply_timeout'));
    }, BROWSER_REPLY_TIMEOUT_MS);
    const fail = (reason: Error) => {
      clearTimeout(timer);
      reject(reason);
    };
    try {
      call((value) => {
        clearTimeout(timer);
        resolve(value);
      }, fail);
    } catch (error) {
      fail(error instanceof Error ? error : new Error('browser_api_failed'));
    }
  });
}

export interface PageProbe {
  readonly documentId: string;
  readonly visible: boolean;
  readonly url: string;
  /** Only Orion echoes its installed script build; desktop keeps the existing execution result. */
  readonly build?: string;
}

/** Chrome's typings mark all namespaces required; Orion's documented subset does not provide all of them. */
export function browserFeatures(api: typeof chrome) {
  const subset = api as unknown as {
    readonly scripting?: typeof chrome.scripting;
    readonly windows?: typeof chrome.windows;
    readonly idle?: typeof chrome.idle;
    readonly webNavigation?: typeof chrome.webNavigation;
    readonly action?: typeof chrome.action;
    readonly browserAction?: typeof chrome.browserAction;
    readonly tabs: {
      readonly executeScript?: (
        tabId: number,
        details: { file: string; frameId?: number; runAt: 'document_start' },
        callback?: (results?: unknown[]) => void,
      ) => Promise<unknown[] | undefined> | undefined;
      readonly captureVisibleTab?: typeof chrome.tabs.captureVisibleTab;
    };
  };
  return subset;
}

/** Read lastError while the native callback is active; it is cleared when that callback returns. */
function receive<T>(ctx: Context, resolve: (value: T) => void, reject: (error: Error) => void, value: T): void {
  const error = ctx.chrome.runtime.lastError;
  if (error !== undefined) reject(new Error(error.message ?? 'browser_api_failed'));
  else resolve(value);
}

/** MV2 callbacks are the native contract; desktop Chrome keeps its Promise calls. */
export async function getTab(ctx: Context, tabId: number): Promise<chrome.tabs.Tab> {
  if (!ctx.mobile) return ctx.chrome.tabs.get(tabId);
  const runId = await observe(ctx, { stage: 'tab_lookup', state: 'pending' }, tabId);
  return nativeReply<chrome.tabs.Tab>((resolve, reject) => {
    ctx.chrome.tabs.get(tabId, (tab) => {
      const failed = ctx.chrome.runtime.lastError !== undefined;
      void observeTabLocation(ctx, tab, runId).then(() =>
        observe(
          ctx,
          {
            stage: 'tab_lookup',
            state: failed ? 'failed' : 'returned',
            result: failed ? 'api_error' : resultType(tab),
          },
          tabId,
          runId,
        ),
      );
      receive(ctx, resolve, reject, tab);
    });
  }).catch(async (error: unknown) => {
    if (!timedOut(error))
      await observe(ctx, { stage: 'tab_lookup', state: 'failed', result: 'api_error' }, tabId, runId);
    await lastError.set(ctx.chrome, timedOut(error) ? 'page_tab_timeout' : 'page_tab_failed', ctx.now());
    throw error;
  });
}

export async function queryTabs(ctx: Context, query: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]> {
  if (!ctx.mobile) return ctx.chrome.tabs.query(query);
  const runId = await observe(ctx, { stage: 'active_tabs', state: 'pending' });
  return nativeReply<chrome.tabs.Tab[]>((resolve, reject) => {
    ctx.chrome.tabs.query(query, (tabs) => {
      const failed = ctx.chrome.runtime.lastError !== undefined;
      void (failed
        ? observe(ctx, { stage: 'active_tabs', state: 'failed', result: 'api_error' }, undefined, runId)
        : Array.isArray(tabs)
          ? observeTabs(ctx, tabs, runId)
          : observe(ctx, { stage: 'active_tabs', state: 'returned', result: resultType(tabs) }, undefined, runId));
      receive(ctx, resolve, reject, tabs);
    });
  }).catch(async (error: unknown) => {
    if (!timedOut(error))
      await observe(ctx, { stage: 'active_tabs', state: 'failed', result: 'api_error' }, undefined, runId);
    await lastError.set(ctx.chrome, timedOut(error) ? 'page_query_timeout' : 'page_query_failed', ctx.now());
    throw error;
  });
}

export async function captureViewport(ctx: Context, windowId: number, tabId?: number): Promise<string> {
  if (!ctx.mobile) return ctx.chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  const runId = await observe(ctx, { stage: 'screenshot', state: 'pending' }, tabId);
  return nativeReply<string>((resolve, reject) => {
    ctx.chrome.tabs.captureVisibleTab({ format: 'png' }, (data) => {
      const failed = ctx.chrome.runtime.lastError !== undefined;
      void observe(
        ctx,
        { stage: 'screenshot', state: failed ? 'failed' : 'returned', result: failed ? 'api_error' : resultType(data) },
        tabId,
        runId,
      );
      receive(ctx, resolve, reject, data);
    });
  }).catch(async (error: unknown) => {
    if (!timedOut(error))
      await observe(ctx, { stage: 'screenshot', state: 'failed', result: 'api_error' }, tabId, runId);
    throw error;
  });
}

type PageCommand =
  | { readonly type: 'recall-probe' }
  | {
      readonly type: 'recall-capture-current';
      readonly expectedDocumentId: string;
      readonly url: string;
      readonly build: string;
    };

/** Read the listener already installed for a known mobile document, without repeating file injection. */
export async function readInstalledPage(ctx: Context, tabId: number, command: PageCommand): Promise<unknown> {
  const runId = await diagnosticRunId(ctx, tabId);
  const stage = command.type === 'recall-probe' ? 'probe_reply' : 'capture_reply';
  await observe(ctx, { stage, state: 'pending' }, tabId, runId);
  return nativeReply<unknown>((resolve, reject) => {
    ctx.chrome.tabs.sendMessage(tabId, command, (value: unknown) => {
      const failed = ctx.chrome.runtime.lastError !== undefined;
      void observe(
        ctx,
        { stage, state: failed ? 'failed' : 'returned', result: failed ? 'api_error' : resultType(value) },
        tabId,
        runId,
      );
      receive(ctx, resolve, reject, value);
    });
  }).catch(async (error: unknown) => {
    if (!timedOut(error)) await observe(ctx, { stage, state: 'failed', result: 'api_error' }, tabId, runId);
    throw error;
  });
}

/**
 * Whether a frame of the page shows a sensitive field, which the script in the page's own document cannot see (desktop
 * only); null when a frame did not answer in time, so what it shows is unknown. A frame that failed to load shows no
 * page, and Chrome does not list another extension's frames.
 */
export async function sensitiveFrame(ctx: Context, tabId: number): Promise<boolean | null> {
  try {
    const frames = (await ctx.chrome.webNavigation.getAllFrames({ tabId })) ?? [];
    const documentIds = frames
      .filter((frame) => frame.frameId !== 0 && frame.documentLifecycle === 'active' && !frame.errorOccurred)
      .map((frame) => frame.documentId);
    if (documentIds.length === 0) return false;
    // Without injectImmediately one frame that never finishes loading would hold every answer.
    const answers = await nativeReply<chrome.scripting.InjectionResult[]>((resolve, reject) => {
      ctx.chrome.scripting
        .executeScript({ target: { tabId, documentIds }, files: ['capture.js'], injectImmediately: true })
        .then(resolve, reject);
    });
    if (answers.some(({ result }) => result === true)) return true;
    return answers.length === documentIds.length && answers.every(({ result }) => result === false) ? false : null;
  } catch {
    return null;
  }
}

/** Chrome MV3 uses scripting; Orion MV2 installs its guarded top-frame listener through tabs.executeScript. */
export async function executeFile(
  ctx: Context,
  tabId: number,
  file: 'probe.js' | 'capture.js',
  documentId?: string,
): Promise<unknown> {
  if (!ctx.mobile) {
    const [first] = await ctx.chrome.scripting.executeScript({
      target: { tabId, ...(documentId === undefined ? { frameIds: [0] } : { documentIds: [documentId] }) },
      files: [file],
    });
    return first?.result;
  }
  if (file !== 'probe.js') throw new Error('mobile_capture_requires_guard');
  const execute = browserFeatures(ctx.chrome).tabs.executeScript;
  if (execute === undefined) throw new Error('browser_api_unavailable');
  // Repeated tab events must not each wait for Orion's unanswered injection completion.
  // New documents and scripts from an older install still need the current listener installed.
  try {
    const installed = await readInstalledPage(ctx, tabId, { type: 'recall-probe' });
    if (probeError(installed) === null && (installed as PageProbe).build === ctx.build) return installed;
  } catch {
    // A new document has no receiver yet; the existing installation path follows.
  }
  const runId = await observe(ctx, { stage: 'probe_injection', state: 'pending' }, tabId);
  // Orion's file-injection completion did not yield a usable probe. Use the standard content-message reply.
  await nativeReply<undefined>((resolve, reject) => {
    let completed = false;
    const complete = (value: unknown, error?: Error) => {
      if (completed) return;
      completed = true;
      void observe(
        ctx,
        {
          stage: 'probe_injection',
          state: error === undefined ? 'returned' : 'failed',
          result: error === undefined ? resultType(value) : 'api_error',
        },
        tabId,
        runId,
      );
      if (error === undefined) resolve(undefined);
      else reject(error);
    };
    const execution = execute.call(ctx.chrome.tabs, tabId, { file: 'probe.js', runAt: 'document_start' }, (value) => {
      const error = ctx.chrome.runtime.lastError;
      complete(value, error === undefined ? undefined : new Error(error.message ?? 'browser_api_failed'));
    });
    if (typeof execution?.then === 'function') {
      void execution.then(
        (value) => {
          complete(value);
        },
        (error: unknown) => {
          complete(undefined, error instanceof Error ? error : new Error('browser_api_failed'));
        },
      );
    }
  }).catch(async (error: unknown) => {
    // An unanswered completion does not establish whether the listener was installed. Ask it once below.
    if (timedOut(error)) return;
    await observe(ctx, { stage: 'probe_injection', state: 'failed', result: 'api_error' }, tabId, runId);
    throw error;
  });
  return readInstalledPage(ctx, tabId, { type: 'recall-probe' });
}

/** A fixed field failure identifies malformed native replies without retaining any returned values. */
function probeError(value: unknown): string | null {
  if (value === null || value === undefined) return 'page_probe_missing_reply';
  if (typeof value !== 'object' || Array.isArray(value)) return 'page_probe_invalid_reply_type';
  const probe = value as Record<string, unknown>;
  if (probe['documentId'] === undefined) return 'page_probe_missing_document_id';
  if (typeof probe['documentId'] !== 'string') return 'page_probe_invalid_document_id';
  if (probe['visible'] === undefined) return 'page_probe_missing_visibility';
  if (typeof probe['visible'] !== 'boolean') return 'page_probe_invalid_visibility';
  if (probe['url'] === undefined) return 'page_probe_missing_url';
  if (typeof probe['url'] !== 'string') return 'page_probe_invalid_url';
  return null;
}

/** Initial focus installs a probe; capture rechecks only the listener for its established document. */
export async function probePage(ctx: Context, tabId: number, expectedDocumentId?: string): Promise<PageProbe | null> {
  let failureCode = 'page_tab_failed';
  try {
    const tab = await getTab(ctx, tabId);
    failureCode = 'page_probe_failed';
    if (tab.incognito || (await pageOf(tab.url ?? '', await currentDenylist(ctx))) === null) return null;
    const value =
      ctx.mobile && expectedDocumentId !== undefined
        ? await readInstalledPage(ctx, tabId, { type: 'recall-probe' })
        : await executeFile(ctx, tabId, 'probe.js');
    const error = probeError(value);
    if (error !== null) {
      await lastError.set(ctx.chrome, error, ctx.now());
      return null;
    }
    const probe = value as PageProbe;
    if (ctx.mobile && probe.build !== ctx.build) {
      await lastError.set(ctx.chrome, 'page_probe_failed', ctx.now());
      return null;
    }
    return expectedDocumentId !== undefined && probe.documentId !== expectedDocumentId ? null : probe;
  } catch (error) {
    await lastError.set(
      ctx.chrome,
      timedOut(error) ? failureCode.replace('_failed', '_timeout') : failureCode,
      ctx.now(),
    );
    return null;
  }
}
