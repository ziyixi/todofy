/**
 * A Worker's half of the private rows (rows.ts): it asks Home's `ShellApps` entrypoint (its `SHELL` service binding)
 * for them and writes them into the owner page it serves, one `<meta name="pc-shell-apps">` before `</head>`. The rows
 * are kept for a few minutes per isolate, and a slow or failed answer leaves the page as it was (the switcher then
 * uses the rows it last saw, or the public list). The page checks every field (rows.ts shellAppRows); this side only
 * bounds the list. No imports, DOM-free: `@ziyixi/ui-shell/inject`.
 */

/** The page's `<meta name>` that carries the rows. */
export const SHELL_APPS_META = 'pc-shell-apps';
/** At most this many rows; more is a broken source, not a longer menu. */
export const SHELL_ROWS_MAX = 16;
/** How long an isolate keeps the rows it was given. */
export const SHELL_ROWS_TTL_MS = 5 * 60_000;
/** How long a page waits for Home before it is served without the rows. */
export const SHELL_ROWS_WAIT_MS = 1_500;

/** Home's `ShellApps` entrypoint, as a Worker's `SHELL` service binding gives it. */
export interface ShellAppsSource {
  privateApps(): unknown;
}

type Rows = readonly object[];

function bounded(answer: unknown): Rows | undefined {
  if (!Array.isArray(answer) || answer.length > SHELL_ROWS_MAX) return undefined;
  const rows: unknown[] = answer;
  return rows.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))
    ? (rows as Rows)
    : undefined;
}

async function ask<Answer>(
  call: () => unknown,
  check: (answer: unknown) => Answer | undefined,
): Promise<Answer | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), SHELL_ROWS_WAIT_MS);
  });
  try {
    return check(await Promise.race([Promise.resolve(call()), late]));
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** One of Home's answers to a page's Worker: `read` gives it, `forget` drops the kept one (tests). */
export interface KeptAnswer<Source, Answer> {
  read(source: Source | undefined, now?: number): Promise<Answer | undefined>;
  forget(): void;
}

/**
 * What `call` answers for a source, once `check` accepts it: kept SHELL_ROWS_TTL_MS per isolate, and past that while
 * the source does not answer within SHELL_ROWS_WAIT_MS; undefined without a source or when it never answered.
 */
export function keptAnswer<Source, Answer>(
  call: (source: Source) => unknown,
  check: (answer: unknown) => Answer | undefined,
): KeptAnswer<Source, Answer> {
  let kept: { readonly source: Source; readonly at: number; readonly answer: Answer } | undefined;
  return {
    read: async (source, now = Date.now()) => {
      if (source === undefined) return undefined;
      const own = kept?.source === source ? kept : undefined;
      if (own !== undefined && now - own.at < SHELL_ROWS_TTL_MS) return own.answer;
      const answer = await ask(() => call(source), check);
      if (answer === undefined) return own?.answer;
      kept = { source, at: now, answer };
      return answer;
    },
    forget: () => {
      kept = undefined;
    },
  };
}

const rowsAnswer = keptAnswer((source: ShellAppsSource) => source.privateApps(), bounded);

/** Forget the kept rows (tests). */
export function forgetShellApps(): void {
  rowsAnswer.forget();
}

/**
 * The private rows from `source` (keptAnswer), or undefined when there is no source or it never answered.
 */
export function privateShellApps(source: ShellAppsSource | undefined, now?: number): Promise<Rows | undefined> {
  return rowsAnswer.read(source, now);
}

/** `value` as a page's `<meta>`: JSON, with every markup character escaped for an attribute. */
function jsonMeta(name: string, value: unknown): string {
  const json = JSON.stringify(value).replace(/[&<>"']/g, (character) => `&#${character.codePointAt(0) ?? 0};`);
  return `<meta name="${name}" content="${json}">`;
}

/** The rows as the page's `<meta>`. */
export function shellAppsMeta(rows: Rows): string {
  return jsonMeta(SHELL_APPS_META, rows);
}

function isPage(response: Response): boolean {
  const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  return response.status === 200 && mediaType === 'text/html' && response.body !== null;
}

/**
 * `response` with one of Home's answers in its `<head>`, as `<meta name>`, when it is an HTML page (200, text/html,
 * with a body) and `read` gave one; otherwise `response` itself, unasked for anything but a page. The new response
 * keeps the status and headers but the body's length and tag.
 */
export async function withPageMeta(response: Response, name: string, read: () => Promise<unknown>): Promise<Response> {
  if (!isPage(response)) return response;
  const value = await read();
  if (value === undefined) return response;
  const page = await response.text();
  const end = page.search(/<\/head>/i);
  const body = end < 0 ? page : page.slice(0, end) + jsonMeta(name, value) + page.slice(end);
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('etag');
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/** `response` with the private rows in its `<head>` when it is a page and `source` answered (withPageMeta). */
export async function withShellApps(response: Response, source: ShellAppsSource | undefined): Promise<Response> {
  return source === undefined ? response : withPageMeta(response, SHELL_APPS_META, () => privateShellApps(source));
}

/** What a Worker serves its files from: an assets binding, or that binding through shellAssets. */
export interface PageSource {
  fetch(request: Request): Promise<Response>;
}

/**
 * `assets` with the private rows written into every page it serves (withShellApps), for a front door that takes one. A
 * browser that opens a page says so: Home is then asked while the page is read, not after it.
 */
export function shellAssets(assets: PageSource, source: ShellAppsSource | undefined): PageSource {
  return {
    fetch: async (request) => {
      const opens = source !== undefined && request.headers.get('sec-fetch-mode') === 'navigate';
      const rows = opens ? privateShellApps(source) : undefined;
      const response = await assets.fetch(request);
      return rows === undefined ? withShellApps(response, source) : withPageMeta(response, SHELL_APPS_META, () => rows);
    },
  };
}
