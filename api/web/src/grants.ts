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

/** The names with `some` in or out. */
const put = (names: readonly string[], some: readonly string[], wanted: boolean): string[] => [
  ...names.filter((name) => !some.includes(name)),
  ...(wanted ? some : []),
];

export const withLevel = (grant: Granted, app: string, level: Level): Granted => ({
  ...grant,
  readApps: put(grant.readApps, [app], level === 'read'),
  changeApps: put(grant.changeApps, [app], level === 'change'),
});

export const withMethods = (grant: Granted, methods: readonly DirectoryMethod[], wanted: boolean): Granted => ({
  ...grant,
  methods: put(
    grant.methods,
    methods.map(({ method }) => method),
    wanted,
  ),
});

const same = (one: readonly string[], other: readonly string[]): boolean =>
  one.length === other.length && one.every((name) => other.includes(name));

export const sameGrant = (one: Granted, other: Granted): boolean =>
  same(one.readApps, other.readApps) && same(one.changeApps, other.changeApps) && same(one.methods, other.methods);

/** A grant without what can no longer be given (an app or a method that is gone, or that only the page has by now). */
export function stillGiven({ readApps, changeApps, methods }: Granted, { apps }: Directory): Granted {
  const given = new Set(
    apps.flatMap(({ app, methods: all }) => [
      app,
      ...all.filter(({ effect }) => effect !== Effect.PAGE_ONLY).map(({ method }) => method),
    ]),
  );
  const there = (names: readonly string[]): string[] => names.filter((name) => given.has(name));
  return { readApps: there(readApps), changeApps: there(changeApps), methods: there(methods) };
}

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

/** What only reads or changes, given one at a time all the same: some of an app that is not open as a whole. */
export const someOf = ({ methods }: DirectoryApp, grant: Granted): DirectoryMethod[] =>
  methods.filter((method) => danger(method) === undefined && grant.methods.includes(method.method));

/** How many of an app's methods read, change something, and are only the page's. */
export function countsOf({ methods }: DirectoryApp) {
  const of = (effect: Effect) => methods.filter((method) => method.effect === effect).length;
  return { reads: of(Effect.READ), changes: of(Effect.CHANGE), pageOnly: of(Effect.PAGE_ONLY) };
}

/** `watch/watch.ui.v1.WatchUiService.GetWatch` without what every method of the app begins with. */
export const shortName = (method: string): string => method.slice(method.lastIndexOf('.') + 1);

export const titleOf = ({ apps }: Directory, id: string): string => apps.find(({ app }) => app === id)?.title ?? id;

/** One line for each kind of thing a program may do; none for nothing. */
export function grantLines(grant: Granted, directory: Directory): string[] {
  const titles = (ids: readonly string[]): string => ids.map((id) => titleOf(directory, id)).join('、');
  const some = directory.apps
    .map((app) => ({ title: app.title, count: someOf(app, grant).length }))
    .filter(({ count }) => count > 0)
    .map(({ title, count }) => `${title} ${String(count)} 项`);
  const alone = directory.apps.flatMap((app) =>
    dangerous(app)
      .filter(({ method }) => grant.methods.includes(method))
      .map(({ explanation }) => `另外允许 ${app.title}：${explanation}`),
  );
  const { readApps, changeApps } = grant;
  return [
    ...(changeApps.length > 0 ? [`能看能改 ${titles(changeApps)}`] : []),
    ...(readApps.length > 0 ? [`只能看 ${titles(readApps)}`] : []),
    ...(some.length > 0 ? [`单独开了 ${some.join('、')}`] : []),
    ...alone,
  ];
}
