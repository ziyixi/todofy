/**
 * The private apps' rows of the shared app switcher (@ziyixi/ui-shell, src/rows.ts): one for each place the private
 * registration's `switcher` lists, which .github/scripts/private_catalog.py writes from each private app's
 * `[platform.switcher]` (its group and its order there) and names the app's page entry. The row takes that entry's
 * name, icon, accent and URL, as a public app's row takes its app.toml entry's. Home checks the rows here as the
 * switcher will (every icon Home's IDL allows is one the switcher draws: .github/scripts/test_ui_shell_apps.py), so a
 * registration whose rows a page would refuse is refused when Home is deployed. Imports nothing but types.
 */
import type { EntryDef } from './registry-types.ts';

/** A switcher row, the shape @ziyixi/ui-shell's ShellApp has. */
export interface ShellRow {
  readonly id: string;
  readonly name: string;
  readonly group: string;
  readonly icon: string;
  readonly hue: string;
  readonly host: string;
  readonly path: string;
  readonly order: number;
}

/** The switcher's groups (@ziyixi/ui-shell GROUPS ids, tools/service-catalog/catalog.py SWITCHER_GROUPS). */
export const SHELL_GROUPS = ['daily', 'research', 'ops'] as const;
/** At most this many rows (@ziyixi/ui-shell SHELL_ROWS_MAX) and this order inside a group (SHELL_ORDER_MAX). */
export const SHELL_ROWS_MAX = 16;
export const SHELL_ORDER_MAX = 99;

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const NAME = /^[^\p{Cc}<>&"']{1,40}$/u;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PATH = /^\/(?:[\w.~-]{1,64}(?:\/[\w.~-]{1,64}){0,7}\/?)?$/;

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The page an entry opens, as a label of `zone` and a path; undefined for any other URL. */
function page(url: string | null | undefined, zone: string): { host: string; path: string } | undefined {
  if (typeof url !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.endsWith(`.${zone}`) ? parsed.hostname.slice(0, -zone.length - 1) : '';
  const plainUrl =
    parsed.protocol === 'https:' &&
    parsed.port === '' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.search === '' &&
    parsed.hash === '' &&
    url === `https://${parsed.hostname}${parsed.pathname}`;
  return plainUrl && LABEL.test(host) && PATH.test(parsed.pathname) ? { host, path: parsed.pathname } : undefined;
}

interface PublicRows {
  readonly ids: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
}

function inRange(order: unknown): order is number {
  return Number.isInteger(order) && (order as number) >= 0 && (order as number) <= SHELL_ORDER_MAX;
}

/** One place's row, or undefined when the place or its entry would make a row the switcher refuses. */
function row(place: unknown, entries: readonly EntryDef[], publicRows: PublicRows, zone: string): ShellRow | undefined {
  if (!plain(place) || Object.keys(place).sort().join() !== 'entry,group,order') return undefined;
  const { entry: id, group, order } = place;
  const entry = entries.find((candidate) => candidate.id === id);
  if (entry === undefined || !(SHELL_GROUPS as readonly unknown[]).includes(group) || !inRange(order)) return undefined;
  const target = page(entry.url, zone);
  const named = ID.test(entry.id) && NAME.test(entry.name);
  const own = !publicRows.ids.has(entry.id) && !publicRows.names.has(entry.name);
  if (target === undefined || !named || !own) return undefined;
  const { name, icon, accent } = entry;
  return { id: entry.id, name, group: group as string, icon, hue: accent, ...target, order };
}

/**
 * The rows of a registration's `switcher` against its entries, or undefined when any place is malformed, names no
 * entry or one twice, or makes a row the switcher would refuse (a name or id a public entry has, a URL outside `zone`).
 */
export function shellRows(
  places: unknown,
  entries: readonly EntryDef[],
  publicRows: PublicRows,
  zone: string,
): readonly ShellRow[] | undefined {
  if (!Array.isArray(places) || places.length > SHELL_ROWS_MAX) return undefined;
  const rows = (places as unknown[]).map((place) => row(place, entries, publicRows, zone));
  if (rows.some((item) => item === undefined)) return undefined;
  const valid = rows as ShellRow[];
  const unique = (key: 'id' | 'name') => new Set(valid.map((item) => item[key])).size === valid.length;
  return unique('id') && unique('name') ? valid : undefined;
}
