import { useEffect, useState } from 'react';

/** How an edition is read: rendered from its structured body, as the frozen email, or as the email's plain text. */
export type ReaderView = 'read' | 'mail' | 'text';
/** What a run's page shows under its timeline, one at a time. */
export type RunPart = 'leads' | 'must' | 'stories' | 'calls' | 'outside';

const DETAIL_KINDS = [
  'direction',
  'node',
  'day',
  'drop',
  'feeds',
  'candidates',
  'stories',
  'review',
  'delivery',
] as const;
/** What the first screen's one window shows: a part of its charts, with an ID where there are several of the kind. */
export interface Opened {
  readonly kind: (typeof DETAIL_KINDS)[number];
  readonly id: string;
}

/** Where the feed stands: the subject it shows, the month it starts from, and the story its window is open on. */
export interface FeedPlace {
  readonly topic?: string;
  readonly month?: string;
  readonly open?: string;
}
/** The time the runs page reads (`30d`, `2026-12-01_2026-12-07`), and what its window is open on. */
export interface RunsPlace {
  readonly time?: string;
  readonly open?: string;
}
/** The time the model page reads, and the step its window is open on. */
export interface ModelsPlace {
  readonly time?: string;
  readonly open?: string;
}
/** The direction or the part of 来源 beside its list, and the source its window is open on. */
export interface SourcesPlace {
  readonly show?: string;
  readonly open?: string;
}

/** A page of the console, from the location hash: no Worker route per page, and a reload keeps the page. */
export type Route =
  | { readonly page: 'overview'; readonly open?: Opened }
  | ({ readonly page: 'issues' } & FeedPlace)
  | { readonly page: 'issue'; readonly id: string; readonly view: ReaderView }
  | ({ readonly page: 'runs' } & RunsPlace)
  | { readonly page: 'run'; readonly id: string; readonly part: RunPart }
  | ({ readonly page: 'sources' } & SourcesPlace)
  | ({ readonly page: 'models' } & ModelsPlace)
  | { readonly page: 'backup'; readonly day?: string };

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MONTH = /^\d{4}-\d{2}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The time a page reads, as RangeBar writes it. */
const TIME = /^(?:all|\d{1,4}[hd]|\d{4}-\d{2}-\d{2}(?:T\d{2})?_\d{4}-\d{2}-\d{2}(?:T\d{2})?)$/;
/** What a page or its window shows: a subject, a story, a run, a step, a source. */
const WORD = /^[A-Za-z0-9_.:-]{1,160}$/;
const VIEWS: readonly ReaderView[] = ['read', 'mail', 'text'];
const PARTS: readonly RunPart[] = ['leads', 'must', 'stories', 'calls', 'outside'];

/** A value of `allowed`, else the first: an unknown query value is never passed on. */
function oneOf<T>(allowed: readonly T[], value: unknown): T {
  return allowed.find((item) => String(item) === value) ?? allowed[0]!;
}

/** The named values of the query that have the form each must have; an unknown value is never passed on. */
function placeOf<T extends string>(
  params: URLSearchParams,
  forms: Readonly<Record<T, RegExp>>,
): Partial<Record<T, string>> {
  const found = Object.entries<RegExp>(forms).map(([name, form]) => [name, params.get(name) ?? '', form] as const);
  const good = found.filter(([, value, form]) => form.test(value)).map(([name, value]) => [name, value] as const);
  return Object.fromEntries(good) as Partial<Record<T, string>>;
}

/** The window in the hash (`day-2026-10-28`, `feeds`), or nothing when it names none. */
function openedOf(value: string | null): Opened | undefined {
  const [, name, id = ''] = /^([a-z]+)(?:-([a-z0-9_-]{1,64}))?$/.exec(value ?? '') ?? [];
  const kind = DETAIL_KINDS.find((each) => each === name);
  return kind === undefined ? undefined : { kind, id };
}

/** Each page by the first part of its hash, from its second part (an ID, else empty) and its query. */
const PAGES: Readonly<Record<string, (id: string, params: URLSearchParams) => Route>> = {
  runs: (id, params) =>
    id
      ? { page: 'run', id, part: oneOf(PARTS, params.get('part')) }
      : { page: 'runs', ...placeOf(params, { time: TIME, open: WORD }) },
  issues: (id, params) =>
    id
      ? { page: 'issue', id, view: oneOf(VIEWS, params.get('view')) }
      : { page: 'issues', ...placeOf(params, { topic: WORD, month: MONTH, open: WORD }) },
  sources: (_, params) => ({ page: 'sources', ...placeOf(params, { show: WORD, open: WORD }) }),
  models: (_, params) => ({ page: 'models', ...placeOf(params, { time: TIME, open: WORD }) }),
  backup: (_, params) => {
    const day = params.get('open') ?? '';
    return DAY.test(day) ? { page: 'backup', day } : { page: 'backup' };
  },
};

function overviewOf(params: URLSearchParams): Route {
  const open = openedOf(params.get('open'));
  return open === undefined ? { page: 'overview' } : { page: 'overview', open };
}

export function routeOf(hash: string): Route {
  const [path = '', query = ''] = hash.replace(/^#\/?/, '').split('?', 2);
  const [name = '', id = '', ...rest] = path.split('/').filter(Boolean);
  const params = new URLSearchParams(query);
  const page = Object.hasOwn(PAGES, name) ? PAGES[name] : undefined;
  return page === undefined ? overviewOf(params) : page(rest.length === 0 && ID.test(id) ? id : '', params);
}

const query = (entries: Readonly<Record<string, string | undefined>>): string => {
  const given = Object.entries(entries).filter((entry): entry is [string, string] => Boolean(entry[1]));
  const text = new URLSearchParams(given).toString();
  return text ? `?${text}` : '';
};

export const runHref = (name: string | undefined, part: RunPart = 'leads'): string =>
  `#/runs/${(name ?? '').replace(/^runs\//, '')}${query({ part: part === 'leads' ? '' : part })}`;
export const runsHref = (place: RunsPlace = {}): string => `#/runs${query({ ...place })}`;
export const issueHref = (name: string | undefined, view: ReaderView = 'read'): string =>
  `#/issues/${(name ?? '').replace(/^editions\//, '')}${query({ view: view === 'read' ? '' : view })}`;
export const issuesHref = (place: FeedPlace = {}): string => `#/issues${query({ ...place })}`;
export const modelsHref = (place: ModelsPlace = {}): string => `#/models${query({ ...place })}`;
export const sourcesHref = (place: SourcesPlace = {}): string => `#/sources${query({ ...place })}`;

/** The first screen, with a window over it. */
export const todayHref = (open?: Opened): string =>
  `#/${query({ open: open === undefined ? '' : open.id === '' ? open.kind : `${open.kind}-${open.id}` })}`;

/** The archive, with the window of one day's issues over it. */
export const backupHref = (day = ''): string => `#/backup${query({ open: day })}`;

/** Whether a page has a window over it. */
const hasWindow = (route: Route): boolean =>
  ('open' in route && route.open !== undefined) || (route.page === 'backup' && route.day !== undefined);

/**
 * Opens a window over the page, changes the one that is open, or closes it. Opening adds a step to the browser's
 * history, so Back closes the window; the others replace that step.
 */
export function openWindow(href: string): void {
  if (hasWindow(routeOf(window.location.hash))) window.location.replace(href);
  else window.location.hash = href;
}
/** Goes to another page of the console. */
export const goTo = (href: string): void => {
  window.location.hash = href;
};
/** Reads another stretch of time on the same page: Back leaves the page rather than step through what was tried. */
export const readTime = (href: string): void => window.location.replace(href);
export const openToday = (open?: Opened): void => openWindow(todayHref(open));
export const openBackup = (day?: string): void => openWindow(backupHref(day));

/** What a page is about, without its window, the time it reads and its part: while that stays, so does the scroll. */
const placeKey = (route: Route): string =>
  JSON.stringify({ ...route, open: undefined, day: undefined, time: undefined, part: undefined });

/** Only this history entry owns the extra pages the reader had open. */
export function savedFeed(): { pages: number; top: number } | undefined {
  return (window.history.state as { feed?: { pages: number; top: number } } | null)?.feed;
}

export function returnToFeed(event: { preventDefault: () => void }): void {
  if ((window.history.state as { fromFeed?: boolean } | null)?.fromFeed) {
    event.preventDefault();
    window.history.back();
  }
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => routeOf(window.location.hash));
  useEffect(() => {
    let shown = routeOf(window.location.hash);
    const update = () => {
      const next = routeOf(window.location.hash);
      if (shown.page === 'issues' && next.page === 'issue') window.history.replaceState({ fromFeed: true }, '');
      if (placeKey(shown) !== placeKey(next) && !(next.page === 'issues' && savedFeed())) window.scrollTo({ top: 0 });
      shown = next;
      setRoute(next);
    };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return route;
}
