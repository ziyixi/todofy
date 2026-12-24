/**
 * 应用's first screen (docs/design.md "Home's pages"): every app's two weeks on one time axis, by group, and beside it
 * who had the most requests, trouble and releases. A name opens the app's page, a mark the day it is on.
 */
import { bars, count, timeline, type Share, type TimelineLane } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { SystemOverview } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import type { CloudflareView, HomeView, RegistryEntry } from '../../../worker/src/api-types.ts';
import { useReleaseHistory, useSystemOverview, useView } from '../api/queries';
import { entryStates } from '../lib/entry-status';
import { lastDays, standing, stateRuns, stretches, type Day, type Stretch } from '../lib/overview';
import { countedStop, dayIndex, releaseRun, releasesByEntry, troubledHours } from '../lib/past';
import { appGroups, appHash, type Reg } from '../lib/registry';
import type { Release } from '../lib/release-history';
import { requestsBy, type AppRequests } from '../lib/usage';
import { ChecksStopped } from './ChecksStopped';
import { EntryWindow, type Picked } from './EntryWindow';
import { NoRequests } from './NoRequests';
import { Empty } from './ui';

/** One app as the board draws it. */
interface Row {
  readonly entry: RegistryEntry;
  readonly group: string;
  /** How it stood; undefined for an app nothing watches, null until read. */
  readonly past: readonly Stretch[] | null | undefined;
  readonly releases: readonly Release[];
  readonly requests: AppRequests | undefined;
}

const open = (entry: string) => () => window.location.assign(appHash(entry));

interface LanesProps {
  rows: readonly Row[];
  days: readonly Day[];
  now: Date;
  onDay: (entry: RegistryEntry, at: number) => void;
}

function Lanes({ rows, days, now, onDay }: LanesProps) {
  const drawing = useMemo(
    () =>
      timeline({
        label: '每个应用最近 14 天的状态和发布，按组排',
        from: days[0]?.from ?? now.getTime(),
        to: now.getTime(),
        zoom: true,
        laneHeight: 23,
        lanes: rows.map(({ entry, group, past, releases, requests }): TimelineLane => {
          const day = (at: number) => () => onDay(entry, at);
          return {
            name: entry.name,
            group,
            note: past === undefined ? '不监控' : requests === undefined ? '' : `${count(requests.requests)} 次`,
            pick: open(entry.id),
            runs: [
              ...stateRuns(past ?? [], (stretch) => onDay(entry, stretch.from)),
              ...releases.map((release) => releaseRun(entry.name, release, now, day(release.at))),
            ],
          };
        }),
      }),
    [rows, days, now, onDay],
  );
  return (
    <Panel
      title="每个应用的两周"
      note="点名字进它的页面，点色带或圆点看那一天；右边是今天（UTC）的请求"
      aside={
        <Legend
          items={[
            { name: '正常', colour: 'ok-soft' },
            { name: '小问题', colour: 'warn' },
            { name: '中断', colour: 'danger' },
            { name: '读不到', colour: 'neutral' },
            { name: '上线', colour: 1 },
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}

const SHOWN = 5;

/** Whether the answer a card is made of was read, could not be, or is on its way. */
type Answer = 'read' | 'failed' | 'pending';
const answerOf = (query: { readonly data: unknown; readonly isError: boolean }): Answer =>
  query.data !== undefined ? 'read' : query.isError ? 'failed' : 'pending';

interface LeadersProps {
  title: string;
  note: string;
  /** Said when the answer was read and nobody leads; never for one that was not. */
  empty: ReactNode;
  answer: Answer;
  parts: Share[];
}

/** The apps that lead in one thing, largest first. */
function Leaders({ title, note, empty, answer, parts }: LeadersProps) {
  const drawing = useMemo(
    () => bars({ label: title, parts: parts.toSorted((a, b) => b.value - a.value).slice(0, SHOWN) }),
    [title, parts],
  );
  return (
    <Panel title={title} note={note} span={4}>
      {answer === 'pending' ? (
        <div className="skeleton-line" aria-hidden="true" />
      ) : answer === 'failed' ? (
        <p className="empty">读不到，过一会儿再看。</p>
      ) : parts.length === 0 ? (
        empty
      ) : (
        <Chart drawing={drawing} />
      )}
    </Panel>
  );
}

const hoursText = (value: number): string => (value < 24 ? `${count(value)} 小时` : `${count(value / 24)} 天`);

/** The rows' amounts that are not zero, each opening its app. */
const share = (rows: readonly Row[], value: (row: Row) => number, text: (value: number, row: Row) => Partial<Share>) =>
  rows
    .map((row) => ({ row, value: value(row) }))
    .filter((each) => each.value > 0)
    .map(({ row, value: amount }): Share => ({
      name: row.entry.name,
      value: amount,
      text: '',
      pick: open(row.entry.id),
      ...text(amount, row),
    }));

/** Who leads in requests today, and in trouble and releases over the two weeks. */
const leadingOf = (rows: readonly Row[]) => ({
  requests: share(
    rows,
    (row) => row.requests?.requests ?? 0,
    (value, row) => {
      const errors = row.requests?.workers.reduce((sum, worker) => sum + worker.errors, 0) ?? 0;
      return { text: count(value), ...(errors > 0 ? { sub: `错 ${count(errors)}` } : {}) };
    },
  ),
  troubled: share(
    rows,
    (row) => troubledHours(row.past ?? []),
    (value, row) => ({
      text: hoursText(value),
      colour: (row.past ?? []).some(({ state }) => state === 'danger') ? 'danger' : 'warn',
    }),
  ),
  released: share(
    rows,
    (row) => row.releases.length,
    (value) => ({ text: `${String(value)} 次` }),
  ),
});

function rowsOf(
  reg: Reg,
  overview: SystemOverview | undefined,
  releases: ReadonlyMap<string, Release[]>,
  cloudflare: CloudflareView | undefined,
): Row[] {
  const requests = cloudflare === undefined ? [] : requestsBy(reg, cloudflare.workers);
  return appGroups(reg).flatMap(({ domain, entries }) =>
    entries.map((entry): Row => {
      const history = overview?.entries.find(({ id }) => id === entry.id);
      return {
        entry,
        group: domain.name,
        past:
          overview === undefined ? null : history === undefined ? undefined : stretches(history, overview.starts_at),
        releases: releases.get(entry.id) ?? [],
        requests: requests.find((app) => app.entry === entry.id),
      };
    }),
  );
}

/** Every app at once; `failure` is said in its place when the two weeks cannot be read. */
export function AppsBoard({
  reg,
  home,
  now,
  failure,
}: {
  reg: Reg;
  home: HomeView | undefined;
  now: Date;
  failure: (error: unknown) => ReactNode;
}) {
  const query = useSystemOverview();
  const releases = useReleaseHistory();
  // The same read as the page's (one query): here for whether it failed.
  const usage = useView('cloudflare', true);
  const history = releases.data;
  // A view without a single reading of the usage knows no requests, not none.
  const cloudflare = usage.data?.usage.fetched_at == null ? undefined : usage.data;
  const overview = query.data;
  const generated = overview?.generated_at;
  // The chart's clock is the answer's: it repaints when the page reads again, not every few seconds.
  const at = useMemo(() => (generated === undefined ? new Date() : new Date(generated)), [generated]);
  const days = useMemo(() => lastDays(at), [at]);
  const released = useMemo(() => releasesByEntry(reg, history, days), [reg, history, days]);
  const rows = useMemo(() => rowsOf(reg, overview, released, cloudflare), [reg, overview, released, cloudflare]);
  const leading = useMemo(() => leadingOf(rows), [rows]);
  const [picked, setPicked] = useState<Picked | null>(null);
  const onDay = useCallback(
    (entry: RegistryEntry, moment: number) =>
      setPicked({
        title: entry.name,
        entry: entry.id,
        stop: countedStop(overview, entry.id),
        day: dayIndex(days, moment),
      }),
    [overview, days],
  );
  const requests = rows.reduce((sum, row) => sum + (row.requests?.requests ?? 0), 0);
  const ids = new Set(rows.map((row) => row.entry.id));
  // With Home's own, which the home view leaves out.
  const states = entryStates(reg.entries, home);
  const levels = states?.filter((state) => ids.has(state.id)).map((state) => state.level);
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">应用</h1>
      <Facts
        items={[
          { name: '应用', value: standing(rows.length, levels) },
          { name: '今天的请求', value: cloudflare === undefined ? '—' : count(requests) },
          {
            name: '最近 14 天上线',
            value:
              history === undefined ? '—' : `${String(rows.reduce((sum, row) => sum + row.releases.length, 0))} 次`,
          },
        ]}
      />
      <ChecksStopped states={states} now={now} />
      {query.isError && overview === undefined ? failure(query.error) : null}
      <Board>
        <Lanes rows={rows} days={days} now={at} onDay={onDay} />
        <Leaders
          title="今天谁的请求最多"
          note="UTC 的今天到现在"
          empty={<NoRequests />}
          answer={usage.data !== undefined && cloudflare === undefined ? 'failed' : answerOf(usage)}
          parts={leading.requests}
        />
        <Leaders
          title="两周里谁不顺"
          note="小问题和中断加起来多久"
          empty={<Empty>两周里都正常。</Empty>}
          answer={answerOf(query)}
          parts={leading.troubled}
        />
        <Leaders
          title="两周里谁上线最多"
          note="一次上线算一次"
          empty={<Empty>还没有上线的记录。</Empty>}
          answer={answerOf(releases)}
          parts={leading.released}
        />
      </Board>
      {picked === null || overview === undefined ? null : (
        <EntryWindow
          reg={reg}
          picked={picked}
          history={overview.entries.find((entry) => entry.id === picked.entry)}
          startsAt={overview.starts_at}
          releases={released.get(picked.entry ?? '')}
          now={at}
          onDay={(day) => setPicked({ ...picked, day })}
          onClose={() => setPicked(null)}
        />
      )}
    </div>
  );
}
