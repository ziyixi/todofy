import { Segmented } from '@ziyixi/ui-kit';
import { columns, matrix, timeline } from '@ziyixi/ui-charts';
import { Chart, Detail } from '@ziyixi/ui-charts/react';
import { useMemo, useState } from 'react';
import type { Episode, EntryHistory, MapStop, Throughput } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import { formatDayTime, formatUtcDay } from '../lib/format';
import { signalName } from '../lib/signals';
import { amount, dayCell, lastDays, stateRuns, stretches, within, type Day, type Stretch } from '../lib/overview';
import { releaseRun } from '../lib/past';
import { appHash, entryOf, readIn, type Reg } from '../lib/registry';
import type { Release } from '../lib/release-history';
import { httpsUrl } from '../lib/url';
import { Row, Rows } from './ui';

/** What 总览 opens: a stop of the map or an app of the matrix, and the day picked there. */
export interface Picked {
  readonly title: string;
  readonly entry: string | null;
  /** The stop whose amounts it shows. */
  readonly stop: MapStop | null;
  /** Which of the fourteen days, or null for all of them. */
  readonly day: number | null;
}

const NONE: readonly Release[] = [];

type Span = 'hours' | 'days';

/** How much went through a stop: by hour over the last day, or by day over the last month. */
function Amounts({ title, throughput }: { title: string; throughput: Throughput }) {
  const { hours, days, unit } = throughput;
  const [span, setSpan] = useState<Span>(hours.length > 0 ? 'hours' : 'days');
  const drawing = useMemo(() => {
    const byHour = span === 'hours';
    return columns({
      label: `${title}，${byHour ? '过去 24 小时每小时' : '每天'}的数量`,
      at: byHour
        ? hours.map((hour) => `${String(new Date(hour.starts_at).getHours())}:00`)
        : days.map((day) => `${String(Number(day.day.slice(5, 7)))}/${String(Number(day.day.slice(8)))}`),
      series: [{ name: unit, values: (byHour ? hours : days).map((each) => each.value) }],
      height: 190,
      format: (value) => amount(value, unit),
    });
  }, [title, hours, days, unit, span]);
  if (days.length === 0 && hours.length === 0) return null;
  return (
    <section>
      <div className="window-head">
        <h3>经过多少</h3>
        {hours.length > 0 && days.length > 0 ? (
          <Segmented<Span>
            label="时间范围"
            options={[
              { value: 'hours', label: '24 小时' },
              { value: 'days', label: '每天' },
            ]}
            value={span}
            onChange={setSpan}
          />
        ) : null}
      </div>
      <Chart drawing={drawing} />
    </section>
  );
}

function EpisodeRows({
  reg,
  entry,
  episodes,
  now,
}: {
  reg: Reg;
  entry: string;
  episodes: readonly Episode[];
  now: Date;
}) {
  return (
    <Rows label="出过的问题">
      {episodes.map((episode) => (
        <Row
          key={`${episode.code}-${episode.opened_at}`}
          title={signalName(reg, entry, episode.code)}
          aside={
            <span className="small muted">
              {formatDayTime(episode.opened_at, now)} 到{' '}
              {episode.last_at === null ? '现在' : formatDayTime(episode.last_at, now)}
            </span>
          }
        />
      ))}
    </Rows>
  );
}

/** What the half hours say of a span no item explains: a short trouble leaves its colour here and no item. */
function Unexplained({ all, span, name }: { all: readonly Stretch[]; span: Pick<Day, 'from' | 'to'>; name: string }) {
  const { state, text } = dayCell(all, span);
  const why = state === 'danger' || state === 'warn' ? '，没有留下原因' : '';
  return (
    <p className="small muted">
      {name}
      {text === '正常' ? '没有出过问题' : `${text}${why}`}。
    </p>
  );
}

/** How the app stood: fourteen days to pick from, then the picked day by the half hour. */
function States({
  reg,
  entry,
  title,
  history,
  startsAt,
  releases,
  day,
  onDay,
  now,
}: {
  reg: Reg;
  entry: string;
  title: string;
  history: EntryHistory;
  startsAt: string;
  releases: readonly Release[];
  day: number | null;
  onDay: (day: number | null) => void;
  now: Date;
}) {
  const days = useMemo(() => lastDays(now), [now]);
  const all = useMemo(() => stretches(history, startsAt), [history, startsAt]);
  const strip = useMemo(
    () =>
      matrix({
        label: `${title}，最近 14 天，每天一格`,
        at: days.map((each) => each.label),
        rows: [{ name: '每天', cells: days.map((each) => dayCell(all, each)) }],
        every: 1,
        pick: (_, column) => onDay(column),
      }),
    [title, days, all, onDay],
  );
  const first = days[0];
  const last = days.at(-1);
  const picked = day === null ? undefined : days[day];
  const from = picked?.from ?? first?.from ?? now.getTime();
  const to = picked?.to ?? last?.to ?? now.getTime();
  const live = useMemo(
    () => releases.filter((release) => picked !== undefined && release.at >= picked.from && release.at < picked.to),
    [releases, picked],
  );
  const line = useMemo(
    () =>
      picked === undefined
        ? null
        : timeline({
            label: `${title}，${picked.label} 每半小时的状态`,
            from: picked.from,
            to: picked.to,
            lanes: [
              { name: '状态', runs: stateRuns(within(all, picked)) },
              ...(live.length === 0
                ? []
                : [{ name: '上线', runs: live.map((release) => releaseRun(title, release, now)) }]),
            ],
          }),
    [title, picked, all, live, now],
  );
  const episodes = history.episodes.filter(
    (episode) => Date.parse(episode.opened_at) < to && (episode.last_at === null || Date.parse(episode.last_at) > from),
  );
  return (
    <section>
      <div className="window-head">
        <h3>状态</h3>
        {picked === undefined ? null : (
          <button type="button" className="link-button" onClick={() => onDay(null)}>
            看全部 14 天
          </button>
        )}
      </div>
      <Chart drawing={strip} />
      {line === null ? null : <Chart drawing={line} />}
      {episodes.length > 0 ? (
        <EpisodeRows reg={reg} entry={entry} episodes={episodes} now={now} />
      ) : (
        <Unexplained all={all} span={{ from, to }} name={picked === undefined ? '这 14 天' : `${picked.label} `} />
      )}
    </section>
  );
}

/** Where to go on: the app itself, and its page here (what it reports, its operations, its backup). */
function Links({ reg, entry }: { reg: Reg; entry: string }) {
  const known = entryOf(reg, entry);
  const url = httpsUrl(known?.url) ?? readIn(reg, known)?.url ?? null;
  return (
    <p className="window-links">
      {url === null ? null : <a href={url}>打开{known?.name}</a>}
      <a href={appHash(entry)}>信号、操作和备份</a>
    </p>
  );
}

/** The window of an app or a stop of the map: how much went through it, how it stood, and where to go on. */
export function EntryWindow({
  reg,
  picked,
  history,
  startsAt,
  releases = NONE,
  here = false,
  now,
  onDay,
  onClose,
}: {
  reg: Reg;
  picked: Picked;
  history: EntryHistory | undefined;
  startsAt: string;
  /** Its releases of the two weeks, on the pages that read them. */
  releases?: readonly Release[];
  /** Opened on the app's own page: no way there. */
  here?: boolean;
  now: Date;
  onDay: (day: number | null) => void;
  onClose: () => void;
}) {
  const { title, entry, stop } = picked;
  const throughput = stop?.throughput ?? null;
  const first = throughput?.days[0];
  return (
    <Detail title={title} onClose={onClose}>
      {throughput === null ? null : <Amounts title={title} throughput={throughput} />}
      {first === undefined || (throughput?.days.length ?? 0) > 14 ? null : (
        <p className="small muted">每天的数量从 {formatUtcDay(first.day)}开始记。</p>
      )}
      {history === undefined ? null : (
        <States
          reg={reg}
          entry={entry ?? ''}
          title={title}
          history={history}
          startsAt={startsAt}
          releases={releases}
          day={picked.day}
          onDay={onDay}
          now={now}
        />
      )}
      {entry === null || here ? null : <Links reg={reg} entry={entry} />}
    </Detail>
  );
}
