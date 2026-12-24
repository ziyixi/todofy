/**
 * The system map (docs/design.md "The overview"): what goes into the system, through which apps, and what comes out.
 * The public apps' stops are here; a private app's come with the private registration (private-catalog.ts `map`), so no
 * name of one is in this repository. A stop's amounts come from its app's daily counters, which the tick records half
 * hour by half hour (status-days.ts TRACED counters).
 */

/** Where an amount is read: an entry's ops-v1 counter. */
export interface MapReading {
  readonly entry: string;
  readonly counter: string;
  /**
   * `day`: counts up over a UTC day (`requests_today`); `rolling`: the app's own last 24 hours (`received_24h`);
   * `gauge`: how much there is now.
   */
  readonly kind: 'day' | 'rolling' | 'gauge';
  readonly unit: string;
}

export interface MapStopDef {
  readonly id: string;
  readonly title: string;
  /** The entry whose state it shows and which it opens; null for a source outside the system. */
  readonly entry: string | null;
  readonly column: number;
  readonly row: number;
  readonly reading?: MapReading;
  /** For work done once a day: the entry's signal whose `since` says when it last was. */
  readonly last_signal?: { readonly entry: string; readonly code: string };
}

export interface MapLinkDef {
  readonly source: string;
  readonly target: string;
  /** The row it takes across a column between them. */
  readonly via?: number;
  /** Its amount: what the stop it reaches counts unless named here; null: nothing counts it. */
  readonly reading?: MapReading | null;
}

export interface SystemMap {
  readonly stops: readonly MapStopDef[];
  readonly links: readonly MapLinkDef[];
  /** What every app stands on, shown under the map (column and row unused). */
  readonly base: readonly MapStopDef[];
}

export const MAP_COLUMNS = 4;
/** Bounds of a whole map (SystemOverview's max_items). */
export const MAP_STOPS_MAX = 40;
export const MAP_LINKS_MAX = 60;
export const MAP_BASE_MAX = 8;

const reading = (entry: string, counter: string, unit: string, kind: MapReading['kind'] = 'day'): MapReading => ({
  entry,
  counter,
  kind,
  unit,
});

const RECEIVED = reading('mail-hero', 'ingest_today_messages', '封');
const FETCHED = reading('watch', 'fetches_today', '次');
const VISITED = reading('recall', 'visits_today', '页');
const DELIVERED = { entry: 'newsletter', code: 'newsletter_delivery_accepted' };

/** The public apps' part of the map. */
export const PUBLIC_MAP: SystemMap = {
  stops: [
    { id: 'mailbox', title: '邮箱', entry: null, column: 0, row: 0.5, reading: RECEIVED },
    { id: 'feeds', title: '订阅源', entry: null, column: 0, row: 2 },
    { id: 'pages', title: '盯着的页面', entry: null, column: 0, row: 3, reading: FETCHED },
    { id: 'browsing', title: '你看的网页', entry: null, column: 0, row: 4, reading: VISITED },
    // The money app reports no amount and no count (its ops-status.ts), so neither stop has a reading.
    { id: 'accounts', title: '账户流水', entry: null, column: 0, row: 5 },
    { id: 'receive', title: '邮件 › 收件', entry: 'mail-hero', column: 1, row: 0.5, reading: RECEIVED },
    { id: 'watch', title: '网页监视', entry: 'watch', column: 1, row: 3, reading: FETCHED },
    {
      id: 'recall',
      title: '浏览记录',
      entry: 'recall',
      column: 1,
      row: 4,
      reading: reading('recall', 'texts_today', '篇正文'),
    },
    {
      id: 'summary',
      title: '邮件 › 摘要',
      entry: 'todofy',
      column: 2,
      row: 0,
      reading: reading('todofy', 'received_24h', '封', 'rolling'),
    },
    {
      id: 'sort',
      title: '邮件 › 分拣',
      entry: 'mailsort',
      column: 2,
      row: 1,
      reading: reading('mailsort', 'decided_today', '封'),
    },
    { id: 'newsletter', title: '采编与投递', entry: 'newsletter', column: 2, row: 2, last_signal: DELIVERED },
    { id: 'flows', title: '自动化', entry: 'flows', column: 2, row: 3 },
    {
      id: 'tasks',
      title: '任务',
      entry: 'tasks',
      column: 3,
      row: 0.5,
      reading: reading('tasks', 'inbox_open', '件在收件箱', 'gauge'),
    },
    { id: 'reading', title: '每日简报', entry: 'newsletter-console', column: 3, row: 2, last_signal: DELIVERED },
    { id: 'search', title: '查找', entry: 'recall', column: 3, row: 4 },
    { id: 'money', title: '钱的流向', entry: 'money', column: 3, row: 5 },
  ],
  links: [
    { source: 'mailbox', target: 'receive' },
    { source: 'receive', target: 'summary' },
    { source: 'receive', target: 'sort' },
    { source: 'summary', target: 'tasks', reading: null },
    { source: 'sort', target: 'tasks', reading: reading('mailsort', 'applied_today', '封') },
    { source: 'feeds', target: 'newsletter', via: 2, reading: null },
    { source: 'newsletter', target: 'reading', reading: null },
    { source: 'pages', target: 'watch' },
    { source: 'watch', target: 'flows', reading: null },
    { source: 'flows', target: 'tasks', reading: null },
    { source: 'browsing', target: 'recall' },
    { source: 'recall', target: 'search', via: 4, reading: reading('recall', 'texts_today', '篇正文') },
    { source: 'accounts', target: 'money', via: 5, reading: null },
  ],
  base: [
    {
      id: 'models',
      title: '模型路由',
      entry: 'model-router',
      column: 0,
      row: 0,
      reading: reading('model-router', 'requests_today', '次'),
    },
    {
      id: 'files',
      title: '存储',
      entry: 'storage',
      column: 0,
      row: 0,
      reading: reading('storage', 'total_bytes', '字节', 'gauge'),
    },
    {
      id: 'server',
      title: '服务器',
      entry: 'fleet',
      column: 0,
      row: 0,
      reading: reading('fleet', 'memory_used_percent', '% 内存', 'gauge'),
    },
  ],
};

const collide = (a: MapStopDef, b: MapStopDef): boolean => a.column === b.column && Math.abs(a.row - b.row) < 1;

/**
 * The registration's part with every stop on a place of its own: the two parts are written apart, so a row it counted on
 * may be a public app's by now. From the first such row on, its rows move under the public ones.
 */
function belowPublic(own: SystemMap): SystemMap {
  const covering = own.stops.filter((stop) => PUBLIC_MAP.stops.some((other) => collide(stop, other)));
  if (covering.length === 0) return own;
  const from = Math.min(...covering.map((stop) => stop.row));
  const down = Math.max(...PUBLIC_MAP.stops.map((stop) => stop.row)) + 1 - from;
  const moved = (row: number): number => (row < from ? row : row + down);
  return {
    ...own,
    stops: own.stops.map((stop) => ({ ...stop, row: moved(stop.row) })),
    links: own.links.map((link) => (link.via === undefined ? link : { ...link, via: moved(link.via) })),
  };
}

/** The whole map: the public part and the registration's. */
export function joinMap(registered: SystemMap | undefined): SystemMap {
  if (registered === undefined) return PUBLIC_MAP;
  const own = belowPublic(registered);
  return {
    stops: [...PUBLIC_MAP.stops, ...own.stops].sort((a, b) => a.column - b.column || a.row - b.row),
    links: [...PUBLIC_MAP.links, ...own.links],
    base: [...PUBLIC_MAP.base, ...own.base],
  };
}

/** Every reading of a map, its links' too. */
export function readings(map: SystemMap): MapReading[] {
  const stops = [...map.stops, ...map.base].flatMap((stop) => (stop.reading === undefined ? [] : [stop.reading]));
  return [...stops, ...map.links.flatMap((link) => (link.reading == null ? [] : [link.reading]))];
}

/** The counters whose every half hour the tick keeps: daily and rolling counts by entry, excluding gauges. */
export function tracedCounters(map: SystemMap): Readonly<Record<string, ReadonlySet<string>>> {
  const traced: Record<string, Set<string>> = {};
  for (const { entry, counter, kind } of readings(map))
    if (kind !== 'gauge') (traced[entry] ??= new Set()).add(counter);
  return traced;
}

const STOP_ID = /^[a-z][a-z0-9-]{0,31}$/;
const COUNTER = /^[a-z][a-z0-9_]{0,63}$/;
const KINDS: readonly unknown[] = ['day', 'rolling', 'gauge'];

type Fields = Readonly<Record<string, unknown>>;
const isRecord = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const only = (value: Fields, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const isText = (value: unknown): boolean => typeof value === 'string' && value.length > 0 && value.length <= 24;
const isRow = (value: unknown): boolean =>
  typeof value === 'number' && value >= 0 && value <= 12 && (value * 2) % 1 === 0;

function isReading(value: unknown, entries: ReadonlySet<unknown>): boolean {
  return (
    isRecord(value) &&
    only(value, ['entry', 'counter', 'kind', 'unit']) &&
    entries.has(value.entry) &&
    typeof value.counter === 'string' &&
    COUNTER.test(value.counter) &&
    KINDS.includes(value.kind) &&
    isText(value.unit)
  );
}

function isStop(value: unknown, entries: ReadonlySet<unknown>): boolean {
  if (!isRecord(value) || !only(value, ['id', 'title', 'entry', 'column', 'row', 'reading', 'last_signal']))
    return false;
  const signal = value.last_signal;
  return (
    typeof value.id === 'string' &&
    STOP_ID.test(value.id) &&
    isText(value.title) &&
    (value.entry === null || entries.has(value.entry)) &&
    Number.isInteger(value.column) &&
    Number(value.column) >= 0 &&
    Number(value.column) < MAP_COLUMNS &&
    isRow(value.row) &&
    (value.reading === undefined || isReading(value.reading, entries)) &&
    (signal === undefined ||
      (isRecord(signal) &&
        only(signal, ['entry', 'code']) &&
        entries.has(signal.entry) &&
        typeof signal.code === 'string' &&
        COUNTER.test(signal.code)))
  );
}

function isLink(value: unknown, stops: ReadonlySet<unknown>, entries: ReadonlySet<unknown>): boolean {
  return (
    isRecord(value) &&
    only(value, ['source', 'target', 'via', 'reading']) &&
    stops.has(value.source) &&
    stops.has(value.target) &&
    (value.via === undefined || isRow(value.via)) &&
    (value.reading == null || isReading(value.reading, entries))
  );
}

/** Whether `value` is a private part of the map: its stops name `entries`, its links stops of either part. */
export function isMapPart(value: unknown, entries: ReadonlySet<unknown>): value is SystemMap {
  if (!isRecord(value) || !only(value, ['stops', 'links', 'base'])) return false;
  if (![value.stops, value.links, value.base].every((part) => Array.isArray(part))) return false;
  // Each member is checked below; nothing reads one before its check.
  const { stops, links, base } = value as unknown as SystemMap;
  if (![...stops, ...base].every((stop) => isStop(stop, entries)) || !links.every(isRecord)) return false;
  const joined = joinMap({ stops, links, base });
  const ids = [...joined.stops, ...joined.base].map((stop) => stop.id);
  const known = new Set<unknown>(ids);
  return (
    known.size === ids.length &&
    joined.stops.length <= MAP_STOPS_MAX &&
    joined.links.length <= MAP_LINKS_MAX &&
    joined.base.length <= MAP_BASE_MAX &&
    links.every((link) => isLink(link, known, entries))
  );
}
