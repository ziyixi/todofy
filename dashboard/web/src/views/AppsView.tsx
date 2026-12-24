import type { Fact } from '@ziyixi/ui-charts';
import { Board, Facts as Line, Figure, Rail, type RailGroup } from '@ziyixi/ui-charts/react';
import { ExternalLink } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import type { AppRecord } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type {
  AppDetail,
  CloudflareView,
  EntryState,
  HomeView,
  OpsView,
  RegistryEntry,
} from '../../../worker/src/api-types.ts';
import { useAppRecord, useBackupOverview, useBackupStatus, useReleaseHistory, useSystemOverview } from '../api/queries';
import { toApiError } from '../api/client';
import { AppPast } from '../components/AppPast';
import { AppsBoard } from '../components/AppsBoard';
import {
  AboutSection,
  BackupSection,
  EntryLevel,
  healthOf,
  ItemsSection,
  OperationsSection,
  SignalsSection,
  StatusNotices,
  UsageSection,
  WebsiteSyncSection,
} from '../components/AppSections';
import { EntryWindow } from '../components/EntryWindow';
import { unreadWord } from '../components/PageRead';
import { Parts, type Part } from '../components/Parts';
import { PasskeysPanel } from '../components/PasskeysPanel';
import { EntryIcon } from '../components/status';
import { Empty, Notice, Pill, Time } from '../components/ui';
import { appBackup, homeBackup, NO_STATUS, NOT_REPORTED, type BackupState } from '../lib/backup';
import { entryStates, metricLabel, metricValue, selfState, statusLine } from '../lib/entry-status';
import { formatNumber, formatRelative } from '../lib/format';
import { itemOver } from '../lib/items';
import { countedStop, dayIndex, releasesByEntry } from '../lib/past';
import { lastDays, LEVEL_STATE } from '../lib/overview';
import { appGroups, appHash, entryOf, readIn, readsStatus, type Reg } from '../lib/registry';
import { lossOf } from '../lib/signals';
import { httpsUrl } from '../lib/url';
import { unreadUsage } from '../lib/usage';
import { routeHash } from '../router';

interface Read {
  home: HomeView | undefined;
  ops: OpsView | undefined;
  cloudflare: CloudflareView | undefined;
}

/**
 * 应用 `#/apps` (DESIGN 4.10; docs/design.md "Home's pages"): every app's two weeks on one chart, and one page per app at
 * `#/apps/<entry>`, beside the list of all of them.
 */
export function AppsView({
  registry,
  app,
  homeFailed,
  now,
  ...read
}: Read & {
  registry: Reg;
  app: string | null;
  /** The home view could not be read: the list says 未知 instead of loading for ever. */
  homeFailed: boolean;
  now: Date;
}) {
  if (app === null)
    return (
      <AppsBoard
        reg={registry}
        home={read.home}
        now={now}
        failure={(error) => (
          <Notice tone="danger" alert>
            读不到这两周的状态：{toApiError(error).message}
          </Notice>
        )}
      />
    );
  const entry = entryOf(registry, app);
  return (
    <div className="pc-railed">
      <AppRail reg={registry} current={app} home={read.home} failed={homeFailed} />
      {entry === undefined ? (
        <Empty>找不到应用「{app}」：注册表里没有它。</Empty>
      ) : (
        <AppPage key={entry.id} reg={registry} entry={entry} now={now} {...read} />
      )}
    </div>
  );
}

/** Every app by group with how it stands, beside the page of one: the way from one app to the next. */
function AppRail({ reg, current, home, failed }: { reg: Reg; current: string; home: Read['home']; failed: boolean }) {
  const groups = useMemo(() => {
    const states = entryStates(reg.entries, home, failed);
    return appGroups(reg).map(({ domain, entries }): RailGroup => ({
      name: domain.name,
      items: entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        href: appHash(entry.id),
        state: LEVEL_STATE[states?.find((state) => state.id === entry.id)?.level ?? 'unknown'],
      })),
    }));
  }, [reg, home, failed]);
  return (
    <Rail
      label="应用"
      groups={groups}
      current={current}
      all={{ name: '全部应用', href: routeHash({ view: 'apps' }) }}
    />
  );
}

/** What the app's Workers did today (UTC); `unread` says why nobody knows: a zero stands only once usage was read. */
function todayOf(entry: RegistryEntry, cloudflare: CloudflareView | undefined, now: Date) {
  const workers = cloudflare?.workers.filter((row) => entry.scripts.includes(row.script)) ?? [];
  const requests = workers.reduce((sum, row) => sum + row.requests, 0);
  const errors = workers.reduce((sum, row) => sum + row.errors, 0);
  return { requests, errors, unread: requests === 0 ? unreadUsage(cloudflare?.usage, now) : null };
}

/** The app's own numbers in one line: its one number, today's requests, its open items and its active signals. */
function factsOf(
  reg: Reg,
  entry: RegistryEntry,
  { home, ops, cloudflare }: Read,
  record: AppRecord | undefined,
  now: Date,
) {
  const out: Fact[] = [];
  const state = home?.entries.find((candidate) => candidate.id === entry.id);
  if (entry.tile_metric !== null)
    out.push({ name: metricLabel(entry.tile_metric), value: state?.metric ? metricValue(state.metric, now) : '—' });
  if (entry.scripts.length > 0) {
    const { requests, unread } = todayOf(entry, cloudflare, now);
    out.push({ name: '今天的请求', value: unread === null ? formatNumber(requests) : '—' });
  }
  const open = record?.items.filter((item) => !itemOver(item)).length;
  out.push({ name: '没好的事项', value: open === undefined ? '—' : formatNumber(open) });
  if (readsStatus(entry, ops)) {
    const card = ops?.apps.find((candidate) => candidate.entry === entry.id);
    out.push({
      name: '活动信号',
      value: card?.status
        ? formatNumber(card.status.signals.filter((signal) => lossOf(reg, entry.id, signal.code) !== 'nothing').length)
        : '—',
    });
  }
  return out;
}

/**
 * The page's header in one row: the app's name, its level (once the home view is read: `leveled`) and its own word where
 * that says something the level does not, and the ways to the app itself.
 */
function AppHeader({
  reg,
  entry,
  state,
  card,
  leveled,
  now,
}: {
  reg: Reg;
  entry: RegistryEntry;
  state: EntryState | undefined;
  card: AppDetail | undefined;
  leveled: boolean;
  now: Date;
}) {
  // The app's own word, only where it says something the entry's level does not (a probe failing beside an ok app).
  const health = card?.status ? healthOf(card.status) : null;
  const word = statusLine(reg, entry, state, now)?.word;
  const checked = state?.checked_at ?? card?.checked_at ?? null;
  const url = httpsUrl(entry.url);
  const reader = readIn(reg, entry);
  const links = [
    ...(url === null ? [] : [{ href: url, name: `打开 ${entry.name}` }]),
    ...(reader === null ? [] : [{ href: reader.url, name: reader.what }]),
  ];
  return (
    <header className="app-head">
      <EntryIcon icon={entry.icon} accent={entry.accent} />
      <div>
        <div className="cluster">
          <h1 id="app-title">{entry.name}</h1>
          {leveled ? <EntryLevel reg={reg} entry={entry} state={state} now={now} /> : null}
          {health !== null && health.label !== word ? <Pill tone={health.tone}>应用自报：{health.label}</Pill> : null}
        </div>
        <p className="small muted">
          {entry.description}
          {checked === null ? null : (
            <>
              ，检查于 <Time iso={checked} now={now} />
            </>
          )}
        </p>
      </div>
      {links.map(({ href, name }) => (
        <a key={href} className="btn btn-secondary" href={href} target="_blank" rel="noreferrer noopener">
          {name}
          <ExternalLink size={14} aria-hidden="true" />
          <span className="visually-hidden">（新标签页）</span>
        </a>
      ))}
    </header>
  );
}

const ratio = (some: number, all: number): string => (all === 0 ? '' : `，${((some / all) * 100).toFixed(1)}%`);

type Extra = Parameters<typeof BackupSection>[0]['extra'];

/** When the app's second copy was made and a backup of it was last read back; 明细 › 备份 says the rest. */
function copiesOf(extra: Extra, unread: string | null, now: Date): Fact[] {
  if (unread !== null) return [{ name: '第二副本和读回校验', value: unread }];
  const copied = extra?.backup?.second_copy?.copy_time;
  const read = extra?.backup?.verification;
  return [
    ...(copied === undefined ? [] : [{ name: '第二副本', value: formatRelative(copied, now) }]),
    ...(read?.end_time === undefined
      ? []
      : [
          {
            name: '读回校验',
            value: read.result === 'passed' ? formatRelative(read.end_time, now) : '没通过',
          },
        ]),
  ];
}

/** The three small cards under the two weeks: its backup, its requests and errors today, and its releases. */
function Figures({
  entry,
  cloudflare,
  backup,
  extra,
  extraUnread,
  released,
  releasedUnread,
  now,
}: {
  entry: RegistryEntry;
  cloudflare: CloudflareView | undefined;
  backup: BackupState;
  extra: Extra;
  /** In place of what an answer would say while it is not read (unreadWord). */
  extraUnread: string | null;
  released: readonly number[];
  releasedUnread: string | null;
  now: Date;
}) {
  const { requests, errors, unread } = todayOf(entry, cloudflare, now);
  const last = released.at(-1);
  return (
    <>
      <Figure
        title="上次备份"
        span={4}
        number={backup.at === null ? '—' : formatRelative(backup.at, now)}
        sub={backup.label === NOT_REPORTED ? '这个应用不报告备份' : backup.label}
        aside={<a href={routeHash({ view: 'backups' })}>备份</a>}
      >
        <Line items={copiesOf(extra, extraUnread, now)} />
      </Figure>
      <Figure
        title="今天的错误"
        span={4}
        number={unread !== null || entry.scripts.length === 0 ? '—' : formatNumber(errors)}
        unit={unread !== null || entry.scripts.length === 0 ? undefined : `/ ${formatNumber(requests)} 次请求`}
        sub={
          entry.scripts.length === 0
            ? '它不是 Worker，用量看它自己的页面'
            : (unread ?? `UTC 的今天${ratio(errors, requests)}`)
        }
        aside={
          entry.scripts[0] === undefined ? undefined : (
            <a href={routeHash({ view: 'usage', script: entry.scripts[0] })}>用量</a>
          )
        }
      />
      <Figure
        title="上次上线"
        span={4}
        number={last === undefined ? '—' : formatRelative(new Date(last).toISOString(), now)}
        sub={
          releasedUnread ??
          (released.length === 0 ? '最近 14 天没有记录到上线' : `最近 14 天 ${String(released.length)} 次`)
        }
        aside={<a href={routeHash({ view: 'releases' })}>发布</a>}
      />
    </>
  );
}

/** Which part of 明细 opens first: what is wrong, else what can be done. */
const firstPart = (entry: RegistryEntry, card: AppDetail | undefined, state: EntryState | undefined): string =>
  entry.id === 'notion-publish'
    ? 'sync'
    : (card?.status?.signals.length ?? 0) > 0 || (state !== undefined && state.level !== 'ok')
      ? 'signals'
      : 'operations';

interface AppPageProps extends Read {
  reg: Reg;
  entry: RegistryEntry;
  now: Date;
}

/**
 * One app's page: its facts, its two weeks (what it handled, how it stood, its releases, items, operations and backups on
 * one axis), three small cards, and everything else one part at a time under 明细.
 */
function AppPage({ reg, entry, now, ...read }: AppPageProps) {
  const { home, ops, cloudflare } = read;
  const record = useAppRecord(entry.id);
  const self = entry.status_type === 'self';
  const ownBackup = useBackupStatus(self);
  // Its second copy and newest verification: Home's own and an ops-v1 app's (GetBackupOverview, shared with 备份).
  const backups = useBackupOverview(self || readsStatus(entry, ops));
  const overview = useSystemOverview().data;
  const history = useReleaseHistory();
  const [day, setDay] = useState<{ readonly index: number | null } | null>(null);
  const generated = overview?.generated_at;
  const at = useMemo(() => (generated === undefined ? new Date() : new Date(generated)), [generated]);
  const days = useMemo(() => lastDays(at), [at]);
  const onDay = useCallback((moment: number) => setDay({ index: dayIndex(days, moment) }), [days, setDay]);
  const releases = useMemo(
    () => releasesByEntry(reg, history.data, days).get(entry.id) ?? [],
    [reg, history.data, days, entry],
  );
  const card = ops?.apps.find((candidate) => candidate.entry === entry.id);
  // Home's own entry is not in the home view: its level is judged from the view's tick, its signals are the strip's own.
  const state = self ? selfState(entry, home) : home?.entries.find((candidate) => candidate.id === entry.id);
  const backup = self
    ? homeBackup(ownBackup.data, ownBackup.isError)
    : readsStatus(entry, ops)
      ? appBackup(card)
      : NO_STATUS;
  const extra = backups.data?.apps.find((app) => app.entry === entry.id);
  // Of an app that reports no backup there is no copy to be told of either.
  const extraUnread = backup.label === NOT_REPORTED ? null : unreadWord(backups);
  const parts = partsOf({ reg, entry, now, ...read }, { record, card, state, backup, extra, extraUnread });
  return (
    <article className="view view-charts" aria-labelledby="app-title">
      <AppHeader reg={reg} entry={entry} state={state} card={card} leveled={home !== undefined} now={now} />
      <Line items={factsOf(reg, entry, read, record.data, now)} />
      <StatusNotices card={card} now={now} />
      <Board>
        <AppPast
          reg={reg}
          entry={entry}
          overview={overview}
          releases={releases}
          record={record.data}
          releasesUnread={unreadWord(history)}
          recordUnread={unreadWord(record)}
          backupAt={backup.at}
          extra={extra}
          now={at}
          onDay={onDay}
        />
        <Figures
          entry={entry}
          cloudflare={cloudflare}
          backup={backup}
          extra={extra}
          extraUnread={extraUnread}
          released={releases.map((release) => release.at)}
          releasedUnread={unreadWord(history)}
          now={now}
        />
        <Parts parts={parts} first={firstPart(entry, card, state)} />
      </Board>
      {day === null || overview === undefined ? null : (
        <EntryWindow
          reg={reg}
          picked={{ title: entry.name, entry: entry.id, stop: countedStop(overview, entry.id), day: day.index }}
          history={overview.entries.find(({ id }) => id === entry.id)}
          startsAt={overview.starts_at}
          releases={releases}
          here
          now={at}
          onDay={(index) => setDay({ index })}
          onClose={() => setDay(null)}
        />
      )}
    </article>
  );
}

interface OwnFacts {
  record: ReturnType<typeof useAppRecord>;
  card: AppDetail | undefined;
  state: EntryState | undefined;
  backup: BackupState;
  extra: Extra;
  extraUnread: string | null;
}

function partsOf({ reg, entry, now, home, ops, cloudflare }: AppPageProps, facts: OwnFacts): Part[] {
  const { record, card, state, backup, extra, extraUnread } = facts;
  const self = entry.status_type === 'self';
  const own =
    self && home !== undefined
      ? [...home.attention.items, ...(home.attention.dismissed_items ?? [])].filter(
          (item) => item.source === 'dashboard',
        )
      : undefined;
  return [
    ...(entry.id === 'notion-publish'
      ? [{ id: 'sync', label: '内容同步', body: <WebsiteSyncSection status={home?.website_sync} now={now} /> }]
      : []),
    {
      id: 'operations',
      label: '操作',
      body: <OperationsSection reg={reg} entry={entry} record={record} ops={ops} now={now} />,
    },
    {
      id: 'signals',
      label: '信号',
      body: <SignalsSection reg={reg} entry={entry} card={card} state={state} own={own} now={now} />,
    },
    { id: 'usage', label: '用量', body: <UsageSection reg={reg} entry={entry} cloudflare={cloudflare} now={now} /> },
    { id: 'items', label: '历史事项', body: <ItemsSection reg={reg} record={record} now={now} /> },
    {
      id: 'backup',
      label: '备份',
      body: <BackupSection backup={backup} extra={extra} unread={extraUnread} now={now} />,
    },
    ...(self ? [{ id: 'passkeys', label: '通行密钥', body: <PasskeysPanel now={now} /> }] : []),
    { id: 'about', label: '这个应用', body: <AboutSection reg={reg} entry={entry} /> },
  ];
}
