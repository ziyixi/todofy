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

let kept: { readonly source: ShellAppsSource; readonly at: number; readonly rows: Rows } | undefined;

/** Forget the kept rows (tests). */
export function forgetShellApps(): void {
  kept = undefined;
}

function bounded(answer: unknown): Rows | undefined {
  if (!Array.isArray(answer) || answer.length > SHELL_ROWS_MAX) return undefined;
  const rows: unknown[] = answer;
  return rows.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))
    ? (rows as Rows)
    : undefined;
}

async function ask(source: ShellAppsSource): Promise<Rows | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), SHELL_ROWS_WAIT_MS);
  });
  try {
    return bounded(await Promise.race([Promise.resolve(source.privateApps()), late]));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The private rows from `source` (kept SHELL_ROWS_TTL_MS per isolate, and past that while it does not answer), or
 * undefined when there is no source or it never answered. A server that writes its own switcher (switcherHtml) passes
 * them, checked with shellAppRows, as `extra`.
 */
export async function privateShellApps(
  source: ShellAppsSource | undefined,
  now: number = Date.now(),
): Promise<Rows | undefined> {
  if (source === undefined) return undefined;
  const own = kept?.source === source ? kept : undefined;
  if (own !== undefined && now - own.at < SHELL_ROWS_TTL_MS) return own.rows;
  const rows = await ask(source);
  if (rows === undefined) return own?.rows;
  kept = { source, at: now, rows };
  return rows;
}

/** The rows as the page's `<meta>`: JSON, with every markup character escaped for an attribute. */
export function shellAppsMeta(rows: Rows): string {
  const json = JSON.stringify(rows).replace(/[&<>"']/g, (character) => `&#${character.codePointAt(0) ?? 0};`);
  return `<meta name="${SHELL_APPS_META}" content="${json}">`;
}

function isPage(response: Response): boolean {
  const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  return response.status === 200 && mediaType === 'text/html' && response.body !== null;
}

/**
 * `response` with the private rows in its `<head>` when it is an HTML page (200, text/html, with a body) and `source`
 * answered; otherwise `response` itself. The new response keeps the status and headers but the body's length and tag.
 */
export async function withShellApps(response: Response, source: ShellAppsSource | undefined): Promise<Response> {
  if (source === undefined || !isPage(response)) return response;
  const rows = await privateShellApps(source);
  if (rows === undefined) return response;
  const page = await response.text();
  const end = page.search(/<\/head>/i);
  const body = end < 0 ? page : page.slice(0, end) + shellAppsMeta(rows) + page.slice(end);
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('etag');
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

/** What a Worker serves its files from: an assets binding, or that binding through shellAssets. */
export interface PageSource {
  fetch(request: Request): Promise<Response>;
}

/** `assets` with the private rows written into every page it serves (withShellApps), for a front door that takes one. */
export function shellAssets(assets: PageSource, source: ShellAppsSource | undefined): PageSource {
  return { fetch: async (request) => withShellApps(await assets.fetch(request), source) };
}
