import { ChevronLeft, ExternalLink } from 'lucide-react';
import type {
  AppDetail,
  CloudflareView,
  EntryState,
  HomeView,
  OpsView,
  RegistryEntry,
} from '../../../worker/src/api-types.ts';
import type { AppRecord } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { useAppRecord, useBackupOverview, useBackupStatus } from '../api/queries';
import { AppGrid } from '../components/AppCard';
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
import { PasskeysPanel } from '../components/PasskeysPanel';
import { PlatformKeyPanel } from '../components/PlatformKeyPanel';
import { EntryIcon } from '../components/status';
import { Column, Columns, Empty, Pill, Section, Stats, Time, type StatItem } from '../components/ui';
import { appBackup, homeBackup, NO_STATUS, NOT_REPORTED, type BackupState } from '../lib/backup';
import { entryStates, metricLabel, metricValue, selfState, statusLine } from '../lib/entry-status';
import { formatNumber, formatRelative } from '../lib/format';
import { standing } from '../lib/overview';
import { appGroups, entryOf, readIn, readsStatus, type Reg } from '../lib/registry';
import { httpsUrl } from '../lib/url';
import { routeHash } from '../router';

/**
 * 应用 `#/apps` (DESIGN 4.10; docs/design.md "Home's pages"): every app as a card by group, and one page per app
 * at `#/apps/<entry>`, which the strip's reminders and the items link to.
 */
export function AppsView({
  registry,
  app,
  home,
  homeFailed,
  ops,
  cloudflare,
  now,
}: {
  registry: Reg;
  app: string | null;
  home: HomeView | undefined;
  /** The home view could not be read: the cards say 未知 instead of loading for ever. */
  homeFailed: boolean;
  ops: OpsView | undefined;
  cloudflare: CloudflareView | undefined;
  now: Date;
}) {
  if (app === null) return <AppsIndex reg={registry} home={home} failed={homeFailed} now={now} />;
  const entry = entryOf(registry, app);
  if (entry === undefined) {
    return (
      <div className="view">
        <a className="back" href={routeHash({ view: 'apps' })}>
          <ChevronLeft size={16} aria-hidden="true" />
          全部应用
        </a>
        <Empty>找不到应用「{app}」：注册表里没有它。</Empty>
      </div>
    );
  }
  return (
    <AppPage key={entry.id} reg={registry} entry={entry} home={home} ops={ops} cloudflare={cloudflare} now={now} />
  );
}

/** How a group's apps stand; Home itself is judged from its own tick, on its page. */
function standingOf(entries: readonly RegistryEntry[], home: HomeView | undefined): string {
  const ids = new Set(entries.map((entry) => entry.id));
  return standing(
    entries.length,
    home?.entries.filter((state) => ids.has(state.id)).map((state) => state.level),
  );
}

interface AppsIndexProps {
  reg: Reg;
  home: HomeView | undefined;
  failed: boolean;
  now: Date;
}

function AppsIndex({ reg, home, failed, now }: AppsIndexProps) {
  const states = entryStates(reg.entries, home, failed);
  return (
    <div className="view">
      <div className="view-head">
        <h1>应用</h1>
        <p className="small muted">每个应用一页：状态和要紧的数字，信号、备份、用量、操作和历史事项。</p>
      </div>
      {appGroups(reg).map(({ domain, entries }) => (
        <Section
          key={domain.id}
          id={`apps-${domain.id}`}
          title={domain.name}
          aside={<span className="small muted">{standingOf(entries, home)}</span>}
        >
          <AppGrid entries={entries} states={states} now={now} described label={domain.name} />
        </Section>
      ))}
    </div>
  );
}

/**
 * The app's three numbers: the first three it has of its own number, today's requests (if it has Workers), its open
 * items, its last backup (unless its status shows it reports none) and its active signals. Which ones depends on the
 * app, so the band does not reshuffle while it loads (a value not read yet is a dash); the one exception is 上次备份,
 * left out once the app's first status shows that it reports no backup.
 */
function headline(
  entry: RegistryEntry,
  {
    home,
    ops,
    cloudflare,
    record,
  }: {
    home: HomeView | undefined;
    ops: OpsView | undefined;
    cloudflare: CloudflareView | undefined;
    record: AppRecord | undefined;
  },
  backup: BackupState,
  now: Date,
): StatItem[] {
  const out: StatItem[] = [];
  const state = home?.entries.find((candidate) => candidate.id === entry.id);
  if (entry.tile_metric !== null) {
    out.push({ label: metricLabel(entry.tile_metric), value: state?.metric ? metricValue(state.metric, now) : '—' });
  }
  if (entry.scripts.length > 0) {
    const workers = cloudflare?.workers.filter((row) => entry.scripts.includes(row.script));
    out.push({
      label: '今日请求',
      value: workers === undefined ? '—' : formatNumber(workers.reduce((sum, row) => sum + row.requests, 0)),
      hint: 'UTC 今天',
    });
  }
  const open = record?.items.filter((item) => item.state !== 'closed').length;
  out.push({
    label: '未关闭事项',
    value: open === undefined ? '—' : formatNumber(open),
    ...(record !== undefined && record.items_omitted > 0 ? { hint: `只数最近 ${String(record.items.length)} 条` } : {}),
  });
  if ((entry.status_type === 'self' || readsStatus(entry, ops)) && backup.label !== NOT_REPORTED) {
    out.push({
      label: '上次备份',
      value: backup.at === null ? '—' : formatRelative(backup.at, now),
      hint: backup.label,
    });
  }
  if (readsStatus(entry, ops)) {
    const card = ops?.apps.find((candidate) => candidate.entry === entry.id);
    out.push({
      label: '活动信号',
      value: card?.status
        ? formatNumber(card.status.signals.filter((signal) => signal.severity !== 'info').length)
        : '—',
    });
  }
  return out.slice(0, 3);
}

/**
 * The app's page header: its name, its level (once the home view is read: `leveled`) and its own word where that says
 * something the level does not, when it was checked, and its links.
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
  const word = statusLine(entry, state, now)?.word;
  const checked = state?.checked_at ?? card?.checked_at ?? null;
  const url = httpsUrl(entry.url);
  const reader = readIn(reg, entry);
  return (
    <header className="stack">
      <div className="cluster">
        <EntryIcon icon={entry.icon} accent={entry.accent} />
        <h1 id="app-title">{entry.name}</h1>
        {leveled ? <EntryLevel entry={entry} state={state} now={now} /> : null}
        {health !== null && health.label !== word ? <Pill tone={health.tone}>应用自报：{health.label}</Pill> : null}
      </div>
      <p className="small muted">
        {entry.description}
        {checked !== null ? (
          <>
            {' '}
            · 检查于 <Time iso={checked} now={now} />
          </>
        ) : null}
      </p>
      {url || reader ? (
        <div className="cluster small">
          {url ? (
            <a href={url} target="_blank" rel="noreferrer noopener">
              打开 {entry.name}
              <ExternalLink size={13} aria-hidden="true" />
              <span className="visually-hidden">（新标签页）</span>
            </a>
          ) : null}
          {reader ? (
            <a href={reader.url} target="_blank" rel="noreferrer noopener">
              {reader.what}
              <ExternalLink size={13} aria-hidden="true" />
              <span className="visually-hidden">（新标签页）</span>
            </a>
          ) : null}
        </div>
      ) : null}
    </header>
  );
}

/**
 * One app's page: its status and three numbers on top; then, two columns on a wide screen, 信号 and 操作 on the left,
 * 备份, 用量, 历史事项 and what the registry says about it on the right (one column on a phone, in that order).
 */
function AppPage({
  reg,
  entry,
  home,
  ops,
  cloudflare,
  now,
}: {
  reg: Reg;
  entry: RegistryEntry;
  home: HomeView | undefined;
  ops: OpsView | undefined;
  cloudflare: CloudflareView | undefined;
  now: Date;
}) {
  const record = useAppRecord(entry.id);
  const self = entry.status_type === 'self';
  const ownBackup = useBackupStatus(self);
  // Its second copy and newest verification: Home's own and an ops-v1 app's (GetBackupOverview, shared with 备份).
  const overview = useBackupOverview(self || readsStatus(entry, ops));
  const card = ops?.apps.find((candidate) => candidate.entry === entry.id);
  // Home's own entry is not in the home view: its level is judged from the view's tick, its signals are the strip's own.
  const state = self ? selfState(entry, home) : home?.entries.find((candidate) => candidate.id === entry.id);
  const own =
    self && home !== undefined
      ? [...home.attention.items, ...(home.attention.dismissed_items ?? [])].filter(
          (item) => item.source === 'dashboard',
        )
      : undefined;
  const backup = self ? homeBackup(ownBackup.data) : readsStatus(entry, ops) ? appBackup(card) : NO_STATUS;
  const stats = headline(entry, { home, ops, cloudflare, record: record.data }, backup, now);
  return (
    <article className="view" aria-labelledby="app-title">
      <a className="back" href={routeHash({ view: 'apps' })}>
        <ChevronLeft size={16} aria-hidden="true" />
        全部应用
      </a>
      <AppHeader reg={reg} entry={entry} state={state} card={card} leveled={home !== undefined} now={now} />
      <Stats items={stats} label={`${entry.name}的数字`} />
      <StatusNotices card={card} now={now} />
      <Columns>
        <Column>
          <SignalsSection entry={entry} card={card} state={state} own={own} now={now} />
          {entry.id === 'notion-publish' ? <WebsiteSyncSection status={home?.website_sync} now={now} /> : null}
          <OperationsSection reg={reg} entry={entry} record={record} ops={ops} now={now} />
          {self ? <PasskeysPanel now={now} /> : null}
          {self ? <PlatformKeyPanel now={now} /> : null}
        </Column>
        <Column>
          <BackupSection backup={backup} extra={overview.data?.apps.find((app) => app.entry === entry.id)} now={now} />
          <UsageSection reg={reg} entry={entry} cloudflare={cloudflare} />
          <ItemsSection reg={reg} record={record} now={now} />
          <AboutSection reg={reg} entry={entry} />
        </Column>
      </Columns>
    </article>
  );
}
