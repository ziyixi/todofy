/**
 * The switcher's rows beyond the public list: the private apps, which this public package never names. Home builds them
 * from its private registration (each private app's `[platform.switcher]` and page entry, the same fields a public row
 * takes from app.toml) and serves them over its `ShellApps` service binding; each app's Worker writes them into its page
 * as one `<meta name="pc-shell-apps">` (inject.ts), which the switcher reads (pageApps). DOM-free, so a Worker and Home
 * import it as `@ziyixi/ui-shell/rows`.
 */
import type { Hue } from '@ziyixi/ui-tokens';
import { APPS, GROUPS, type ShellApp } from './apps.ts';
import { ICONS } from './icon-paths.ts';
import { SHELL_ROWS_MAX } from './inject.ts';

export { SHELL_APPS_META, SHELL_ROWS_MAX, shellAppsMeta } from './inject.ts';
export type { ShellApp } from './apps.ts';

/** Where a page keeps the last rows it was given, for a load whose Worker could not ask Home. */
export const SHELL_APPS_STORAGE_KEY = 'pc-shell-apps';
/** An app's place inside its group: 0 to 99 (app.toml `[platform.switcher] order`). */
export const SHELL_ORDER_MAX = 99;

const KEYS = ['id', 'name', 'group', 'icon', 'hue', 'host', 'path', 'order'] as const;
// The tokens' hues, by name only: a page that never imports the tokens at run time still checks a row's hue. The type
// keeps it equal to @ziyixi/ui-tokens HUES (a missing or extra hue does not compile).
const HUES = {
  blue: true,
  green: true,
  teal: true,
  rose: true,
  violet: true,
  slate: true,
  amber: true,
} satisfies Record<Hue, true>;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
// One name, as Home's tile shows it: no control character, no markup character.
const NAME = /^[^\p{Cc}<>&"']{1,40}$/u;
// One label of the owner zone: the page builds the link in its own zone (appUrl).
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// A path on that host: segments of URL-safe characters, never `//`.
const PATH = /^\/(?:[\w.~-]{1,64}(?:\/[\w.~-]{1,64}){0,7}\/?)?$/;

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One row as a ShellApp, or undefined when any field is missing, unknown or out of shape. */
export function shellAppRow(value: unknown): ShellApp | undefined {
  if (!plain(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== KEYS.length || !KEYS.every((key) => Object.hasOwn(value, key))) return undefined;
  const { id, name, group, icon, hue, host, path, order } = value;
  const valid =
    typeof id === 'string' &&
    ID.test(id) &&
    typeof name === 'string' &&
    NAME.test(name) &&
    GROUPS.some((item) => item.id === group) &&
    typeof icon === 'string' &&
    Object.hasOwn(ICONS, icon) &&
    typeof hue === 'string' &&
    Object.hasOwn(HUES, hue) &&
    typeof host === 'string' &&
    HOST.test(host) &&
    typeof path === 'string' &&
    PATH.test(path) &&
    Number.isInteger(order) &&
    (order as number) >= 0 &&
    (order as number) <= SHELL_ORDER_MAX;
  return valid ? (value as unknown as ShellApp) : undefined;
}

/**
 * The valid rows of `value` (an array of at most SHELL_ROWS_MAX), each id once and none of the public list's ids or
 * names; anything else gives no rows at all, so a broken source cannot add half a list.
 */
export function shellAppRows(value: unknown): readonly ShellApp[] {
  if (!Array.isArray(value) || value.length > SHELL_ROWS_MAX) return [];
  const rows = value.map(shellAppRow);
  if (rows.some((row) => row === undefined)) return [];
  const valid = rows as ShellApp[];
  const ids = new Set(valid.map((row) => row.id));
  const names = new Set(valid.map((row) => row.name));
  const clash = APPS.some((app) => ids.has(app.id) || names.has(app.name));
  return ids.size === valid.length && names.size === valid.length && !clash ? valid : [];
}

const groupIndex = (app: ShellApp) => GROUPS.findIndex((group) => group.id === app.group);

/**
 * Every app the switcher lists: the public list, then `added` (the page's rows, then an app's own `extra`), each id
 * once (the first wins), in group order and by `order` inside a group; a row without `order` comes after the ordered
 * ones in its group, in the order given.
 */
export function shellApps(...added: readonly (readonly ShellApp[])[]): readonly ShellApp[] {
  const seen = new Set<string>();
  const apps: ShellApp[] = [];
  for (const app of [...APPS, ...added.flat()]) {
    if (seen.has(app.id)) continue;
    seen.add(app.id);
    apps.push(app);
  }
  return apps
    .map((app, index) => ({ app, index }))
    .sort(
      (a, b) =>
        groupIndex(a.app) - groupIndex(b.app) ||
        (a.app.order ?? SHELL_ORDER_MAX + 1) - (b.app.order ?? SHELL_ORDER_MAX + 1) ||
        a.index - b.index,
    )
    .map(({ app }) => app);
}
