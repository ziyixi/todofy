/**
 * Hash routes of the pages (docs/design.md "Home's pages"; DESIGN 4.10): 总览、事项、应用 (and one page per app)、
 * 发布、用量、备份、流程、请求追踪、后台任务、定时任务. Hash routing needs no Worker change behind Access. The tabs' earlier routes keep working: v1's section
 * anchors (LEGACY_ANCHORS), `#/cloudflare` (now 用量) and `#/ops` (操作与记录, split into 应用 and 事项) are read as
 * their new routes and replaced in place by the canonical hash.
 */
import { RestoreStorageBatchRequestSchema } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { formatMatches } from '@ziyixi/proto/wire-json';
import { withViewTransition } from '@ziyixi/ui-kit';
import { useEffect, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type { ViewId } from '../../worker/src/api-types.ts';
import { isRhythm, type Rhythm } from './lib/rhythms';

/** What 请求追踪 can be narrowed to, each in the address as its name and its value: `#/requests/time/7d/service/todofy`. */
const REQUEST_PARTS = {
  /** The time, as ui-charts' range.ts writes it; the last 24 hours without one. */
  time: /^(?:all|\d{1,4}[hd]|\d{4}-\d\d-\d\d(?:T\d\d)?_\d{4}-\d\d-\d\d(?:T\d\d)?)$/,
  service: /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/,
  /** What the service ran: a step's name, or the handler's. */
  doing: /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/,
  state: /^failed$/,
  /** How long it took (traces.query.v2 DurationBand). */
  took: /^(?:under_10_ms|under_100_ms|under_1_s|under_10_s|under_1_min|from_1_min)$/,
} as const;
type RequestPart = keyof typeof REQUEST_PARTS;
const PART_NAMES = Object.keys(REQUEST_PARTS) as RequestPart[];
export type RequestsRoute = { readonly view: 'requests' } & { readonly [Part in RequestPart]?: string | undefined };

export type Route =
  | { readonly view: 'home' }
  | { readonly view: 'items'; readonly item?: string; readonly state?: RecordState; readonly domain?: string }
  | { readonly view: 'apps'; readonly app?: string; readonly batch?: string }
  | { readonly view: 'releases' }
  | { readonly view: 'usage'; readonly script?: string }
  | { readonly view: 'backups' }
  | RequestsRoute
  | { readonly view: 'jobs' }
  | { readonly view: 'schedules'; readonly rhythm?: Rhythm }
  | { readonly view: 'flows'; readonly flow?: string; readonly stage?: string };

/** A tab. */
export type TabId = Route['view'];

/**
 * The view (GetXView) whose shell a tab shows (the attention strip, the data age): 应用's
 * pages read the ops view's statuses, 用量 the Cloudflare view; 事项, the list of apps, 发布, 请求追踪, 后台任务
 * and 定时任务 show the home view's, 备份 the ops view's.
 */
export const TAB_VIEW: Readonly<Record<TabId, ViewId>> = {
  home: 'home',
  items: 'home',
  apps: 'ops',
  releases: 'home',
  usage: 'cloudflare',
  backups: 'ops',
  requests: 'home',
  jobs: 'home',
  schedules: 'home',
  flows: 'flows',
};

const ITEM_ID = /^M-[1-9][0-9]{0,9}$/;
/** The lists under 事项's 记录: what ended, what is set aside, and what needed no change. */
export const RECORD_STATES = ['closed', 'shelved', 'harmless'] as const;
export type RecordState = (typeof RECORD_STATES)[number];
/** The groups of apps (registry.proto Domain.id). */
const DOMAINS = ['work', 'mail', 'info', 'money', 'platform'];
const FLOW_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** A registry entry's id (registry.proto RegistryEntry.id). */
const ENTRY_ID = /^[a-z][a-z0-9-]{0,31}$/;
const SCRIPT = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** v1 section anchors → the route that now holds that content. */
export const LEGACY_ANCHORS: Readonly<Record<string, string>> = {
  '#apps': '#/apps',
  '#app-mail-hero': '#/apps/mail-hero',
  '#app-todofy': '#/apps/todofy',
  '#quota': '#/usage',
  '#canary': '#/flows/mail-to-task',
  '#actions': '#/apps',
  '#digest': '#/apps',
};

/** #/flows/<flow>[/<stage>]: an attention item opens its flow with that stage selected. */
function flowsRoute(rest: string[]): Route {
  const flow = (rest.length === 1 || rest.length === 2) && FLOW_ID.test(rest[0] as string) ? rest[0] : undefined;
  if (flow === undefined) return { view: 'flows' };
  const stage = rest.length === 2 && FLOW_ID.test(rest[1] as string) ? rest[1] : undefined;
  return stage === undefined ? { view: 'flows', flow } : { view: 'flows', flow, stage };
}

/**
 * #/items/M-17: one item; #/items/group/<domain>: 事项 of one group's apps; #/items/state/<state>, also after a group:
 * with that list of its 记录 (RECORD_STATES).
 */
function itemsRoute(rest: string[]): Route {
  if (rest.length === 1 && ITEM_ID.test(rest[0] as string)) return { view: 'items', item: rest[0] as string };
  const [first, domain, ...then] = rest;
  const grouped = first === 'group' && DOMAINS.includes(domain as string);
  const [key, state, ...more] = grouped ? then : rest;
  const stated = key === 'state' && more.length === 0 ? RECORD_STATES.find((each) => each === state) : undefined;
  return {
    view: 'items',
    ...(grouped ? { domain: domain as string } : {}),
    ...(stated === undefined ? {} : { state: stated }),
  };
}

/** #/requests/<part>/<value>/…, in any order; a part that cannot be read is left out. */
function requestsRoute(rest: string[]): Route {
  const asked: Partial<Record<RequestPart, string>> = {};
  for (let index = 0; index + 1 < rest.length; index += 2) {
    const [part, value] = [rest[index] as RequestPart, rest[index + 1] as string];
    if (Object.hasOwn(REQUEST_PARTS, part) && REQUEST_PARTS[part].test(value)) asked[part] = value;
  }
  // A name belongs to a service.
  if (asked.service === undefined) delete asked.doing;
  return { view: 'requests', ...asked };
}

/** A valid batch link is a prompt on Storage's page. The old #/ops addresses have no such prompt. */
function appsRoute(view: 'apps' | 'ops', rest: string[]): Route {
  const [app, action, batch] = rest;
  if (
    view === 'apps' &&
    rest.length === 3 &&
    app === 'storage' &&
    action === 'restore' &&
    batch !== undefined &&
    formatMatches(RestoreStorageBatchRequestSchema.file, 'StorageBatch', batch)
  )
    return { view: 'apps', app, batch };
  return rest.length === 1 && app !== undefined && ENTRY_ID.test(app) ? { view: 'apps', app } : { view: 'apps' };
}

/** The pages with nothing to choose in their address. */
const PLAIN_VIEWS = ['backups', 'releases', 'jobs'] as const;

/** A location hash → its route; anything unknown is 总览. */
export function parseHash(hash: string): Route {
  const legacy = Object.hasOwn(LEGACY_ANCHORS, hash) ? (LEGACY_ANCHORS[hash] as string) : hash;
  const parts = legacy
    .replace(/^#\/?/, '')
    .split('/')
    .filter((part) => part !== '');
  const [view, ...rest] = parts;
  if (view === 'flows') return flowsRoute(rest);
  if (view === 'usage' || view === 'cloudflare') {
    const script = rest.length === 2 && rest[0] === 'worker' && SCRIPT.test(rest[1] as string) ? rest[1] : undefined;
    return script === undefined ? { view: 'usage' } : { view: 'usage', script };
  }
  if (view === 'apps' || view === 'ops') return appsRoute(view, rest);
  if (view === 'requests') return requestsRoute(rest);
  if (view === 'items') return itemsRoute(rest);
  // #/schedules/<rhythm>: the assistant's tasks that come this often.
  if (view === 'schedules') return { view, ...(rest.length === 1 && isRhythm(rest[0]) ? { rhythm: rest[0] } : {}) };
  return { view: PLAIN_VIEWS.find((plain) => plain === view) ?? 'home' };
}

const joined = (...parts: readonly (string | undefined)[]): string =>
  parts.filter((part) => part !== undefined).join('/');

/** The canonical hash of a route. */
export function routeHash(route: Route): string {
  switch (route.view) {
    case 'home':
      return '#/';
    case 'items':
      if (route.item !== undefined) return `#/items/${route.item}`;
      return [
        '#/items',
        ...(route.domain === undefined ? [] : ['group', route.domain]),
        ...(route.state === undefined ? [] : ['state', route.state]),
      ].join('/');
    case 'apps':
      if (route.app === 'storage' && route.batch !== undefined) return `#/apps/storage/restore/${route.batch}`;
      return route.app === undefined ? '#/apps' : `#/apps/${route.app}`;
    case 'usage':
      return route.script === undefined ? '#/usage' : `#/usage/worker/${route.script}`;
    case 'backups':
      return '#/backups';
    case 'releases':
      return '#/releases';
    case 'requests':
      return [
        '#/requests',
        ...PART_NAMES.flatMap((part) => {
          const value = route[part];
          return value === undefined ? [] : [part, value];
        }),
      ].join('/');
    case 'jobs':
      return '#/jobs';
    case 'schedules':
      return joined('#/schedules', route.rhythm);
    case 'flows':
      return route.flow === undefined ? '#/flows' : joined('#/flows', route.flow, route.stage);
  }
}

/** The canonical hash an earlier route is replaced by in place, or null for a current one. */
export function canonicalHash(hash: string): string | null {
  if (Object.hasOwn(LEGACY_ANCHORS, hash)) return LEGACY_ANCHORS[hash] as string;
  return /^#\/?(cloudflare|ops)(\/|$)/.test(hash) ? routeHash(parseHash(hash)) : null;
}

function subscribe(onChange: () => void): () => void {
  const handle = () => withViewTransition(onChange, flushSync);
  window.addEventListener('hashchange', handle);
  return () => window.removeEventListener('hashchange', handle);
}

/** The current route, following hashchange. An earlier route is replaced by its canonical hash in place. */
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  useEffect(() => {
    const canonical = canonicalHash(hash);
    if (canonical !== null) window.history.replaceState(null, '', canonical);
  }, [hash]);
  return parseHash(hash);
}
