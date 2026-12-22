import { useEffect, useState } from 'react';

/** Which editions of a month the 期刊 page shows. */
export type IssueFilter = 'all' | 'delivered' | 'unsent' | 'test';
/** How an edition is read: rendered from its structured body, as the frozen email, or as the email's plain text. */
export type ReaderView = 'read' | 'mail' | 'text';
/** The ranges the 模型 page sums, in issue dates (the API's `day_count`). */
export type UsageRange = 7 | 30 | 90;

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

/** A page of the console, from the location hash: no Worker route per page, and a reload keeps the page. */
export type Route =
  | { readonly page: 'overview'; readonly open?: Opened }
  | { readonly page: 'issues'; readonly month: string; readonly filter: IssueFilter }
  | { readonly page: 'issue'; readonly id: string; readonly view: ReaderView }
  | { readonly page: 'runs'; readonly month: string }
  | { readonly page: 'run'; readonly id: string }
  | { readonly page: 'sources' }
  | { readonly page: 'models'; readonly days: UsageRange }
  | { readonly page: 'backup'; readonly day?: string };

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MONTH = /^\d{4}-\d{2}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const FILTERS: readonly IssueFilter[] = ['all', 'delivered', 'unsent', 'test'];
const VIEWS: readonly ReaderView[] = ['read', 'mail', 'text'];
const RANGES: readonly UsageRange[] = [7, 30, 90];

/** A value of `allowed`, else the first: an unknown query value is never passed on. */
function oneOf<T>(allowed: readonly T[], value: unknown): T {
  return allowed.find((item) => String(item) === value) ?? allowed[0]!;
}

const monthOf = (params: URLSearchParams): string => {
  const month = params.get('month') ?? '';
  return MONTH.test(month) ? month : '';
};

/** The window in the hash (`day-2026-10-28`, `feeds`), or nothing when it names none. */
function openedOf(value: string | null): Opened | undefined {
  const [, name, id = ''] = /^([a-z]+)(?:-([a-z0-9_-]{1,64}))?$/.exec(value ?? '') ?? [];
  const kind = DETAIL_KINDS.find((each) => each === name);
  return kind === undefined ? undefined : { kind, id };
}

/** Each page by the first part of its hash, from its second part (an ID, else empty) and its query. */
const PAGES: Readonly<Record<string, (id: string, params: URLSearchParams) => Route>> = {
  runs: (id, params) => (id ? { page: 'run', id } : { page: 'runs', month: monthOf(params) }),
  issues: (id, params) =>
    id
      ? { page: 'issue', id, view: oneOf(VIEWS, params.get('view')) }
      : { page: 'issues', month: monthOf(params), filter: oneOf(FILTERS, params.get('show')) },
  sources: () => ({ page: 'sources' }),
  models: (_, params) => ({ page: 'models', days: oneOf(RANGES, params.get('days')) }),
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

const query = (entries: Record<string, string>): string => {
  const text = new URLSearchParams(Object.entries(entries).filter(([, value]) => value !== '')).toString();
  return text ? `?${text}` : '';
};

export const runHref = (name: string | undefined): string => `#/runs/${(name ?? '').replace(/^runs\//, '')}`;
export const runsHref = (month = ''): string => `#/runs${query({ month })}`;
export const issueHref = (name: string | undefined, view: ReaderView = 'read'): string =>
  `#/issues/${(name ?? '').replace(/^editions\//, '')}${query({ view: view === 'read' ? '' : view })}`;
export const issuesHref = (month = '', filter: IssueFilter = 'all'): string =>
  `#/issues${query({ month, show: filter === 'all' ? '' : filter })}`;
export const modelsHref = (days: UsageRange): string => `#/models${query({ days: days === 7 ? '' : String(days) })}`;

/** The first screen, with a window over it. */
export const todayHref = (open?: Opened): string =>
  `#/${query({ open: open === undefined ? '' : open.id === '' ? open.kind : `${open.kind}-${open.id}` })}`;

/** The archive, with the window of one day's issues over it. */
export const backupHref = (day = ''): string => `#/backup${query({ open: day })}`;

/** Whether a page has a window over it. */
const hasWindow = (route: Route): boolean =>
  (route.page === 'overview' && route.open !== undefined) || (route.page === 'backup' && route.day !== undefined);

/**
 * Opens a window over the page, changes the one that is open, or closes it. Opening adds a step to the browser's
 * history, so Back closes the window; the others replace that step.
 */
function openWindow(href: string): void {
  if (hasWindow(routeOf(window.location.hash))) window.location.replace(href);
  else window.location.hash = href;
}
export const openToday = (open?: Opened): void => openWindow(todayHref(open));
export const openBackup = (day?: string): void => openWindow(backupHref(day));

export function useRoute(): Route {
  const [route, setRoute] = useState(() => routeOf(window.location.hash));
  useEffect(() => {
    let shown = routeOf(window.location.hash);
    const update = () => {
      const next = routeOf(window.location.hash);
      // A window opening or closing over a page leaves the page where it stood.
      if (shown.page !== next.page || !(hasWindow(shown) || hasWindow(next))) window.scrollTo({ top: 0 });
      shown = next;
      setRoute(next);
    };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return route;
}
