import { columns, matrix, SERIES_ORDER, split, systemMap, type MapStop as Stop } from '@ziyixi/ui-charts';
import { Board, Chart, Figure, Legend, Panel, StateMark } from '@ziyixi/ui-charts/react';
import { LinkButton, Segmented } from '@ziyixi/ui-kit';
import { useCallback, useMemo, useState } from 'react';
import type { MapStop, SystemOverview } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import type { CloudflareView, EntryState, Level, OpsView } from '../../../worker/src/api-types.ts';
import { toApiError } from '../api/client';
import {
  useBackupOverview,
  useBackupStatus,
  useReleaseHistory,
  useReleasesView,
  useSystemOverview,
  type useView,
} from '../api/queries';
import { ChecksStopped } from '../components/ChecksStopped';
import { EntryWindow, type Picked } from '../components/EntryWindow';
import { ReadAgain, unreadWord } from '../components/PageRead';
import { ScheduleFigure } from '../components/ScheduleFigure';
import { EntryIcon } from '../components/status';
import { Button, Notice } from '../components/ui';
import { appBackup, homeBackup } from '../lib/backup';
import { entryChip } from '../lib/entry-chip';
import { entryStates } from '../lib/entry-status';
import { formatPercent, formatRelative } from '../lib/format';
import { LEVEL, QUOTA } from '../lib/labels';
import {
  affectedApps,
  amount,
  dayCell,
  lastDays,
  LEVEL_STATE,
  linkBusy,
  linkWidth,
  cycleDays,
  cycleEnd,
  providerName,
  standing,
  stopText,
  stretches,
  type Period,
} from '../lib/overview';
import { median, minutes, perDay, leads, releases } from '../lib/release-history';
import { counts } from '../lib/releases';
import { appGroups, byDomain, domainOf, entryOf, nameOf, readsStatus, type Reg } from '../lib/registry';
import { unreadUsage } from '../lib/usage';
import { routeHash } from '../router';

const DAY_MS = 86_400_000;

/** The entries' states now (entryStates: with Home's own); undefined until the home view is read. */
type States = readonly EntryState[] | undefined;

/** The level an entry shows now; unknown until it is read. */
const levelOf = (states: States, entry: string | null): Level =>
  states?.find((state) => state.id === entry)?.level ?? 'unknown';

const PERIODS: { value: Period; label: string }[] = [
  { value: 'day', label: '24 小时' },
  { value: 'week', label: '7 天' },
];

interface MapPanelProps {
  reg: Reg;
  overview: SystemOverview;
  states: States;
  at: Date;
  onPick: (picked: Picked) => void;
}

/** 整个系统现在怎么转: the map over what every app stands on. */
function MapPanel({ reg, overview, states, at, onPick }: MapPanelProps) {
  const [period, setPeriod] = useState<Period>('day');
  const drawing = useMemo(() => {
    const node = (stop: MapStop): Stop => {
      const entry = entryOf(reg, stop.entry);
      const level = levelOf(states, stop.entry);
      const open = stop.entry !== null || stop.throughput !== null;
      return {
        id: stop.id,
        name: stop.title,
        text: stopText(stop, period, at),
        column: stop.column,
        row: stop.row,
        ...(entry === undefined
          ? {}
          : {
              state: LEVEL_STATE[level],
              word: LEVEL[level].word,
              picture: () => entryChip(entry),
              rows: [{ name: '组', value: domainOf(reg, entry.id)?.name ?? '' }],
            }),
        ...(open ? { pick: () => onPick({ title: stop.title, entry: stop.entry, stop, day: null }) } : {}),
      };
    };
    const unit = new Map(overview.stops.map((stop) => [stop.id, stop.throughput?.unit ?? '']));
    return systemMap({
      label: '整个系统：东西从哪来，经过哪些应用，变成什么',
      stops: overview.stops.map(node),
      routes: overview.links.map((link) => {
        const value = period === 'day' ? link.last_day : link.last_week;
        const word = unit.get(link.target) || unit.get(link.source) || '';
        return {
          from: link.source,
          to: link.target,
          via: link.via,
          width: linkWidth(link, period),
          text: value === null ? null : amount(value, word),
          busy: linkBusy(link, period),
        };
      }),
    });
  }, [reg, overview, states, period, at, onPick]);
  return (
    <Panel
      title="整个系统现在怎么转"
      note="线越粗、点越密，经过的越多（取对数）；断了的变红，点停下"
      span={8}
      aside={<Segmented<Period> label="时间范围" options={PERIODS} value={period} onChange={setPeriod} />}
    >
      <Chart drawing={drawing} />
      <ul className="map-base" aria-label="每个应用都用到的">
        {overview.base.map((stop) => {
          const entry = entryOf(reg, stop.entry);
          return (
            <li key={stop.id}>
              <button
                type="button"
                className="pc-map-stop"
                data-state={LEVEL_STATE[levelOf(states, stop.entry)]}
                onClick={() => onPick({ title: stop.title, entry: stop.entry, stop, day: null })}
              >
                {entry === undefined ? null : <EntryIcon icon={entry.icon} accent={entry.accent} small />}
                <span className="pc-map-words">
                  <b>{stop.title}</b> <small>{stopText(stop, period, at)}</small>
                </span>
                <StateMark state={LEVEL_STATE[levelOf(states, stop.entry)]} />
              </button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

/** Both the facts and the fourteen-day chart open the app's usual detail. */
function pickedApp(reg: Reg, overview: SystemOverview, id: string, day: number | null): Picked {
  return {
    title: nameOf(reg, id),
    entry: id,
    stop: [...overview.stops, ...overview.base].find((stop) => stop.entry === id && stop.throughput !== null) ?? null,
    day,
  };
}

/** 最近 14 天: every app, one cell a day, by group. */
function DaysPanel({
  reg,
  overview,
  at,
  onPick,
}: {
  reg: Reg;
  overview: SystemOverview;
  at: Date;
  onPick: (picked: Picked) => void;
}) {
  const drawing = useMemo(() => {
    const days = lastDays(at);
    const open = (id: string, day: number | null) => onPick(pickedApp(reg, overview, id, day));
    const entries = byDomain(reg, overview.entries, (entry) => entry.id);
    return matrix({
      label: '每个应用最近 14 天，每天一格，按组排',
      at: days.map((day) => day.label),
      rows: entries.map((entry) => {
        const all = stretches(entry, overview.starts_at);
        return {
          name: nameOf(reg, entry.id),
          group: domainOf(reg, entry.id)?.name ?? '其他',
          cells: days.map((day) => dayCell(all, day)),
          pickName: () => open(entry.id, null),
        };
      }),
      rowHeight: Math.max(18, Math.min(25, Math.floor(344 / Math.max(1, entries.length)))),
      pick: (row, column) => open((entries[row] as { id: string }).id, column),
    });
  }, [reg, overview, at, onPick]);
  return (
    <Panel
      title="最近 14 天"
      note="每个应用每天一格，按组排"
      span={4}
      aside={
        <Legend
          items={[
            { name: '正常', colour: 'ok-soft' },
            { name: '小问题', colour: 'warn' },
            { name: '中断过', colour: 'danger' },
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}

const usd = (value: number): string => `$${value < 10 ? value.toFixed(1) : String(Math.round(value))}`;

/** 本期模型费用: what the providers cost since Model Router's budget cycle began, and where it will end at this pace. */
function SpendFigure({ overview, ops }: { overview: SystemOverview; ops: OpsView | undefined }) {
  const { spend } = overview;
  const drawing = useMemo(
    () =>
      split({
        label: '本期模型费用，按供应商',
        parts: (spend?.providers ?? []).map((provider, index) => ({
          name: providerName(provider.provider),
          value: provider.usd,
          text: usd(provider.usd),
          colour: SERIES_ORDER[index] ?? 'neutral',
        })),
      }),
    [spend],
  );
  const counters = ops?.apps.find((app) => app.entry === 'model-router')?.status?.counters;
  const cycle = counters === undefined ? null : cycleDays(counters);
  const end = spend === null || cycle === null ? null : cycleEnd(spend.usd, cycle);
  const left = cycle === null ? '按模型路由的预算周期算' : `这一期还剩 ${String(Math.ceil(cycle.left))} 天`;
  return (
    <Figure
      title="本期模型费用"
      span={3}
      number={spend === null ? '—' : usd(spend.usd)}
      sub={end === null ? left : `${left}，照现在的速度期末约 ${usd(end)}`}
    >
      {spend === null ? null : (
        <>
          <Chart drawing={drawing} />
          <Legend
            items={spend.providers.slice(0, 4).map((provider, index) => ({
              name: `${providerName(provider.provider)} ${usd(provider.usd)}`,
              colour: SERIES_ORDER[index] ?? 'neutral',
            }))}
          />
        </>
      )}
    </Figure>
  );
}

/** Cloudflare 额度: the highest line, and the four that lead. */
function QuotaFigure({ cloudflare, now }: { cloudflare: CloudflareView | undefined; now: Date }) {
  const usage = cloudflare?.usage;
  const top = (usage?.rows ?? [])
    .filter((row) => row.percent !== null)
    .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))
    .slice(0, 4);
  const over = (usage?.rows ?? []).filter((row) => (row.projected_percent ?? 0) >= 100);
  const left =
    usage?.billing_period_end == null
      ? null
      : Math.max(0, Math.ceil((Date.parse(`${usage.billing_period_end}T00:00:00Z`) + DAY_MS - now.getTime()) / DAY_MS));
  const unread = unreadUsage(usage, now);
  const fate = [
    ...(left === null ? [] : [`账期还剩 ${String(left)} 天`]),
    ...(over.length === 0 ? [] : [`${over.map((row) => QUOTA[row.id]).join('、')}会不够`]),
    ...(unread !== null ? [unread] : over.length === 0 ? ['都够用'] : []),
  ];
  return (
    <Figure
      title="Cloudflare 额度"
      span={3}
      number={top[0] === undefined ? '—' : formatPercent(top[0].percent ?? 0)}
      unit={top[0] === undefined ? '' : QUOTA[top[0].id]}
      sub={fate.join('，')}
      aside={<a href={routeHash({ view: 'usage' })}>用量</a>}
    >
      <ul className="mini-bars">
        {top.map((row) => (
          <li key={row.id}>
            <span>{QUOTA[row.id]}</span>
            <i>
              <i style={{ width: `${String(Math.min(100, row.percent ?? 0))}%` }} />
            </i>
            <span className="muted">{formatPercent(row.percent ?? 0)}</span>
          </li>
        ))}
      </ul>
    </Figure>
  );
}

/** 发布: how many went live today, by day over two weeks. */
function ReleaseFigure({ at }: { at: Date }) {
  const query = useReleaseHistory();
  const history = query.data;
  const all = useMemo(() => (history === undefined ? [] : releases(history)), [history]);
  const days = useMemo(() => lastDays(at), [at]);
  const values = useMemo(() => perDay(all, days), [all, days]);
  const drawing = useMemo(
    () =>
      columns({
        label: '最近 14 天每天发布了几次',
        at: days.map((day) => day.label),
        series: [{ name: '发布', values }],
        axis: false,
        height: 52,
        format: (value) => `${String(value)} 次`,
      }),
    [days, values],
  );
  const lead = history === undefined ? null : median(leads(history).map((each) => each.total));
  return (
    <Figure
      title="发布"
      span={2}
      number={history === undefined ? '—' : String(values.at(-1) ?? 0)}
      unit="次，今天"
      sub={unreadWord(query) ?? (lead === null ? '还没有从合并到上线的记录' : `从合并到上线，中位 ${minutes(lead)}`)}
      aside={<a href={routeHash({ view: 'releases' })}>发布</a>}
    >
      {history === undefined ? null : <Chart drawing={drawing} />}
    </Figure>
  );
}

interface Backup {
  readonly name: string;
  readonly at: string;
}

/** The apps that report a backup, each with its last complete one. */
function backups(reg: Reg, ops: OpsView | undefined, own: ReturnType<typeof useBackupStatus>['data']): Backup[] {
  return appGroups(reg)
    .flatMap(({ entries }) => entries)
    .filter((entry) => entry.status_type === 'self' || readsStatus(entry, ops))
    .flatMap((entry) => {
      const state =
        entry.status_type === 'self'
          ? homeBackup(own)
          : appBackup(ops?.apps.find((candidate) => candidate.entry === entry.id));
      return state.at === null ? [] : [{ name: entry.name, at: state.at }];
    });
}

/** 备份: how old every app's last complete backup is. */
function BackupFigure({ list, at }: { list: readonly Backup[]; at: Date }) {
  const overview = useBackupOverview(true).data;
  const drawing = useMemo(
    () =>
      columns({
        label: '每个应用的上一次完整备份是几小时前',
        at: list.map((backup) => backup.name),
        series: [
          { name: '几小时前', values: list.map((backup) => (at.getTime() - Date.parse(backup.at)) / 3_600_000) },
        ],
        axis: false,
        height: 52,
        format: (value) => `${value.toFixed(value < 10 ? 1 : 0)} 小时前`,
      }),
    [list, at],
  );
  const checked = (overview?.apps ?? []).flatMap((app) => app.backup?.verification?.result ?? []);
  const good = checked.filter((result) => result === 'passed').length;
  return (
    <Figure
      title="备份"
      span={2}
      number={list.length === 0 ? '—' : `${String(fresh(list, at))}`}
      unit={`/ ${String(list.length)} 在一天之内`}
      sub={checked.length === 0 ? '柱高是几小时前备份的' : `读回校验 ${String(good)} / ${String(checked.length)} 完好`}
      aside={<a href={routeHash({ view: 'backups' })}>备份</a>}
    >
      {list.length === 0 ? null : <Chart drawing={drawing} />}
    </Figure>
  );
}

const fresh = (list: readonly Backup[], at: Date): number =>
  list.filter((backup) => at.getTime() - Date.parse(backup.at) <= DAY_MS + 3_600_000).length;

/** What the page's small cards and its facts read beside the overview itself. */
interface Around {
  readonly home: ReturnType<typeof useView<'home'>>;
  readonly cloudflare: CloudflareView | undefined;
  readonly ops: OpsView | undefined;
}

/**
 * 总览 `#/` (docs/design.md "The overview"): the whole system on one screen. The map of what flows through it, every
 * app's last fourteen days, and what it costs, uses, releases, backs up and runs by the clock. It lists nothing to do: trouble is the
 * colour and the shape of the part it is in, and what waits for the owner is in Tasks and on 事项. A click on any part
 * opens its window.
 */
export function OverviewView({ reg, around, now }: { reg: Reg; around: Around; now: Date }) {
  const { cloudflare, ops } = around;
  const home = around.home.data;
  const query = useSystemOverview();
  const units = useReleasesView(true).data;
  const own = useBackupStatus(true).data;
  const [picked, setPicked] = useState<Picked | null>(null);
  const onDay = useCallback((day: number | null) => setPicked((open) => (open === null ? null : { ...open, day })), []);
  const overview = query.data;
  // The charts' clock is the answer's: a page left open repaints when it reads again, not every few seconds.
  const generated = overview?.generated_at;
  const at = useMemo(() => (generated === undefined ? new Date() : new Date(generated)), [generated]);
  const list = useMemo(() => backups(reg, ops, own), [reg, ops, own]);
  const states = useMemo(() => entryStates(reg.entries, home), [reg, home]);
  if (overview === undefined) {
    return query.isError ? (
      <div className="load-error">
        <Notice tone="danger" alert>
          读不到总览：{toApiError(query.error).message}
        </Notice>
        <Button onClick={() => void query.refetch()}>重试</Button>
      </div>
    ) : (
      <div className="skeleton-block" aria-hidden="true" />
    );
  }
  const counted = units === undefined ? null : counts(units);
  const levels = states === undefined ? undefined : overview.entries.map((entry) => levelOf(states, entry.id));
  const affected = affectedApps(overview.entries, levels);
  const checked = home?.refresh.last_tick_at ?? null;
  const stale = query.isError ? query : around.home;
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">总览</h1>
      <ReadAgain query={stale} at={stale.data?.generated_at} now={now} />
      <p className="pc-facts">
        <span>
          应用 <b>{standing(overview.entries.length, levels)}</b>
          {affected.slice(0, 2).map((id, index) => (
            <span key={id}>
              {index === 0 ? ' · ' : '、'}
              <LinkButton onClick={() => setPicked(pickedApp(reg, overview, id, null))}>{nameOf(reg, id)}</LinkButton>
            </span>
          ))}
          {affected.length > 2 ? ` 等 ${String(affected.length)} 个` : ''}
        </span>
        <span>
          上次检查 <b>{checked === null ? '—' : formatRelative(checked, now)}</b>
        </span>
        <span>
          版本 <b>{counted === null ? '—' : `${String(counted.in_sync)} / ${String(units?.units.length ?? 0)} 最新`}</b>
        </span>
        <span>
          备份在一天之内 <b>{list.length === 0 ? '—' : `${String(fresh(list, at))} / ${String(list.length)}`}</b>
        </span>
      </p>
      <ChecksStopped states={states} now={now} />
      <Board>
        <MapPanel reg={reg} overview={overview} states={states} at={at} onPick={setPicked} />
        <DaysPanel reg={reg} overview={overview} at={at} onPick={setPicked} />
        <SpendFigure overview={overview} ops={ops} />
        <QuotaFigure cloudflare={cloudflare} now={now} />
        <ReleaseFigure at={at} />
        <BackupFigure list={list} at={at} />
        <ScheduleFigure span={2} />
      </Board>
      {picked === null ? null : (
        <EntryWindow
          reg={reg}
          picked={picked}
          history={overview.entries.find((entry) => entry.id === picked.entry)}
          startsAt={overview.starts_at}
          now={at}
          onDay={onDay}
          onClose={() => setPicked(null)}
        />
      )}
    </div>
  );
}
