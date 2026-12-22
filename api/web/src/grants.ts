/** What a program may do, as the page shows it and changes it. */
import type { Directory, DirectoryApp, DirectoryMethod } from '@ziyixi/proto/api/ui/v1/program_pb';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';

/** A Grant's fields, without the message around them. */
export interface Granted {
  readonly readApps: string[];
  readonly changeApps: string[];
  readonly methods: string[];
}

/** What the owner says of a program. */
export interface Draft {
  readonly title: string;
  readonly grant: Granted;
}

export const NOTHING: Granted = { readApps: [], changeApps: [], methods: [] };

/** How far an app is open. */
export type Level = 'none' | 'read' | 'change';

export function levelOf(grant: Granted, app: string): Level {
  if (grant.changeApps.includes(app)) return 'change';
  return grant.readApps.includes(app) ? 'read' : 'none';
}

/** The names with `name` in or out. */
const put = (names: readonly string[], name: string, wanted: boolean): string[] => [
  ...names.filter((other) => other !== name),
  ...(wanted ? [name] : []),
];

export const withLevel = (grant: Granted, app: string, level: Level): Granted => ({
  ...grant,
  readApps: put(grant.readApps, app, level === 'read'),
  changeApps: put(grant.changeApps, app, level === 'change'),
});

export const withMethod = (grant: Granted, method: string, wanted: boolean): Granted => ({
  ...grant,
  methods: put(grant.methods, method, wanted),
});

/** What cannot be taken back, or reaches further than the app: given one at a time. */
const DANGEROUS: ReadonlyMap<Effect, string> = new Map<Effect, string>([
  [Effect.DELETE, '删除'],
  [Effect.SPEND, '花钱'],
  [Effect.SEND, '发送'],
  [Effect.OPERATE, '运维'],
]);

export const danger = ({ effect }: DirectoryMethod): string | undefined => DANGEROUS.get(effect);
export const dangerous = ({ methods }: DirectoryApp): DirectoryMethod[] =>
  methods.filter((method) => danger(method) !== undefined);

/** How many of an app's methods read, change something, and are only the page's. */
export function countsOf({ methods }: DirectoryApp) {
  const of = (effect: Effect) => methods.filter((method) => method.effect === effect).length;
  return { reads: of(Effect.READ), changes: of(Effect.CHANGE), pageOnly: of(Effect.PAGE_ONLY) };
}

/** `watch.ui.v1.WatchUiService.GetWatch` without what every method of the app begins with. */
export const shortName = (method: string): string => method.slice(method.lastIndexOf('.') + 1);

/** One line for each kind of thing a program may do; none for nothing. */
export function grantLines(grant: Granted, directory: Directory): string[] {
  const titles = (ids: readonly string[]): string =>
    ids.map((id) => directory.apps.find(({ app }) => app === id)?.title ?? id).join('、');
  const { readApps, changeApps, methods } = grant;
  return [
    ...(changeApps.length > 0 ? [`能看能改 ${titles(changeApps)}`] : []),
    ...(readApps.length > 0 ? [`只能看 ${titles(readApps)}`] : []),
    ...(methods.length > 0 ? [`另外允许 ${methods.map(shortName).join('、')}`] : []),
  ];
}
