/**
 * 发布's charts and the windows they open (docs/design.md "Releases"): who went live when over two weeks, and how long a
 * commit takes from its merge to production. A click opens the commit, the unit or the day.
 */
import { bars, columns, timeline, type TimelineLane, type TimelineRun } from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Figure, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo, type ReactNode } from 'react';
import type { ReleasesView, UnitRelease } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { formatDayTime } from '../lib/format';
import type { Day } from '../lib/overview';
import { appHash, type Reg } from '../lib/registry';
import {
  leads,
  liveAt,
  median,
  medianPerDay,
  minutes,
  perDay,
  releases,
  type Lead,
  type Release,
} from '../lib/release-history';
import { commitUrl, compareText, shortSha, unitEntry, unitName } from '../lib/releases';
import type { ReleaseHistory, ReleasedCommit } from '@ziyixi/proto/dashboard/ui/v1/release_history_wire';
import { Row, Rows } from './ui';

/** What a click on a chart opens. */
export type ReleasePick =
  | { readonly kind: 'commit'; readonly source: string }
  | { readonly kind: 'unit'; readonly unit: string }
  | { readonly kind: 'day'; readonly index: number };

type OnPick = (pick: ReleasePick) => void;

/** A release that took more than one try stands out by shape and colour. */
function releaseRun(name: string, release: Release, now: Date, onPick: OnPick): TimelineRun {
  const again = release.attempt > 1;
  const at = new Date(release.at).toISOString();
  return {
    from: release.at,
    to: release.at,
    colour: again ? 'warn' : 1,
    shape: again ? 'diamond' : 'dot',
    tip: {
      title: name,
      rows: [{ name: formatDayTime(at, now), value: shortSha(release.commit.source) }],
      ...(again ? { note: `第 ${String(release.attempt)} 次才成功` } : {}),
    },
    pick: () => onPick({ kind: 'commit', source: release.commit.source }),
  };
}

interface LanesProps {
  reg: Reg;
  units: readonly UnitRelease[];
  all: readonly Release[];
  days: readonly Day[];
  now: Date;
  onPick: OnPick;
}

function Lanes({ reg, units, all, days, now, onPick }: LanesProps) {
  const drawing = useMemo(() => {
    const from = days[0]?.from ?? now.getTime();
    const lanes = units.map((unit): TimelineLane & { readonly count: number } => {
      const own = all.filter((release) => release.unit === unit.unit && release.at >= from);
      const name = unitName(reg, unit.unit);
      return {
        name,
        count: own.length,
        note: own.length === 0 ? '没有' : `${String(own.length)} 次`,
        runs: own.map((release) => releaseRun(name, release, now, onPick)),
        pick: () => onPick({ kind: 'unit', unit: unit.unit }),
      };
    });
    return timeline({
      label: '每个应用在最近 14 天什么时候上线',
      from,
      to: now.getTime(),
      laneHeight: 22,
      lanes: lanes.toSorted((a, b) => b.count - a.count),
    });
  }, [reg, units, all, days, now, onPick]);
  return (
    <Panel
      title="谁在什么时候上线"
      note="最近 14 天，点一个点看那次提交，点名字看那个应用"
      aside={
        <Legend
          items={[
            { name: '一次成功', colour: 1 },
            { name: '试了几次', colour: 'warn' },
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}

interface MedianProps {
  title: string;
  label: string;
  sub: string;
  all: readonly Lead[];
  days: readonly Day[];
  pick: (lead: Lead) => number | null;
  onPick: OnPick;
}

/** A stretch of every commit's way: its median over two weeks, and day by day. */
function MedianFigure({ title, label, sub, all, days, pick, onPick }: MedianProps) {
  const drawing = useMemo(
    () =>
      columns({
        label,
        at: days.map((day) => day.label),
        series: [{ name: '中位', values: medianPerDay(all, days, pick) }],
        height: 130,
        format: (value) => (value === 0 ? '0' : minutes(value)),
        pick: (index) => onPick({ kind: 'day', index }),
      }),
    [label, all, days, pick, onPick],
  );
  const middle = median(all.map(pick).filter((value) => value !== null));
  return (
    <Figure title={title} span={6} number={middle === null ? '—' : minutes(middle)} sub={sub}>
      <Chart drawing={drawing} />
    </Figure>
  );
}

const wholeWay = (lead: Lead): number => lead.total;
const checksOnly = (lead: Lead): number | null => lead.checks;

export function ReleaseBoard({
  reg,
  units,
  history,
  days,
  now,
  onPick,
}: {
  reg: Reg;
  units: readonly UnitRelease[];
  history: ReleaseHistory;
  days: readonly Day[];
  now: Date;
  onPick: OnPick;
}) {
  const all = useMemo(() => releases(history), [history]);
  const every = useMemo(() => leads(history), [history]);
  return (
    <Board>
      <Lanes reg={reg} units={units} all={all} days={days} now={now} onPick={onPick} />
      <MedianFigure
        title="从合并到上线"
        label="每天的提交从合并到第一个应用上线用了多久，取中位"
        sub="两周的中位，点一天看那天的每次提交"
        all={every}
        days={days}
        pick={wholeWay}
        onPick={onPick}
      />
      <MedianFigure
        title="其中检查花的时间"
        label="每天的提交过检查用了多久，取中位"
        sub="从合并到检查全部通过"
        all={every}
        days={days}
        pick={checksOnly}
        onPick={onPick}
      />
    </Board>
  );
}

// ---- the windows ---------------------------------------------------------------------------------------------

interface WindowProps {
  reg: Reg;
  view: ReleasesView;
  history: ReleaseHistory;
  days: readonly Day[];
  now: Date;
  onPick: OnPick;
}

function CommitLink({ view, source }: { view: ReleasesView; source: string }): ReactNode {
  const href = view.ledger.repository_url === null ? null : commitUrl(view.ledger.repository_url, source);
  return href === null ? null : (
    <p className="window-links">
      <a href={href} target="_blank" rel="noreferrer noopener">
        在 GitHub 看这次提交
      </a>
    </p>
  );
}

/** One commit's way: its checks, then every unit it changed, each until it was live. */
function CommitWindow({ reg, view, commit, now, onPick }: WindowProps & { commit: ReleasedCommit }) {
  const drawing = useMemo(() => {
    const live = commit.units.map((unit) => ({ ...unit, at: Date.parse(unit.live_at) }));
    const merged = commit.merged_at === null ? null : Date.parse(commit.merged_at);
    const checked = commit.checked_at === null ? null : Date.parse(commit.checked_at);
    const first = Math.min(...live.map((unit) => unit.at));
    const begin = merged ?? checked ?? first;
    const lasted = (from: number, to: number): string => minutes((to - from) / 60_000);
    const start = checked !== null && checked <= first ? checked : begin;
    const checks: TimelineLane[] =
      merged === null || checked === null
        ? []
        : [
            {
              name: '检查',
              note: lasted(merged, checked),
              runs: [
                { from: merged, to: checked, colour: 'neutral', tip: { title: '检查', note: lasted(merged, checked) } },
              ],
            },
          ];
    const end = Math.max(...live.map((unit) => unit.at), checked ?? 0);
    return timeline({
      label: `提交 ${shortSha(commit.source)} 从合并到上线`,
      from: begin,
      // A commit with a single known moment still needs a stretch to stand in.
      to: end > begin ? end : begin + 60_000,
      lanes: [
        ...checks,
        ...live
          .toSorted((a, b) => a.at - b.at)
          .map((unit): TimelineLane => ({
            name: unitName(reg, unit.unit),
            note: formatDayTime(unit.live_at, now),
            runs: [
              {
                from: Math.min(start, unit.at),
                to: unit.at,
                colour: unit.attempt > 1 ? 'warn' : 1,
                tip: {
                  title: unitName(reg, unit.unit),
                  rows: [{ name: '上线', value: formatDayTime(unit.live_at, now) }],
                  ...(unit.attempt > 1 ? { note: `第 ${String(unit.attempt)} 次才成功` } : {}),
                },
              },
            ],
            pick: () => onPick({ kind: 'unit', unit: unit.unit }),
          })),
      ],
    });
  }, [reg, commit, now, onPick]);
  return (
    <>
      <p>
        {commit.merged_at === null ? '合并时间没有记录' : `${formatDayTime(commit.merged_at, now)} 合并`}，上线了{' '}
        {commit.units.length} 个应用。
      </p>
      <Chart drawing={drawing} />
      <CommitLink view={view} source={commit.source} />
    </>
  );
}

/** One unit: how often it went live, what runs now next to what is asked for, and its last releases. */
function UnitWindow({ reg, view, history, days, now, onPick, unit }: WindowProps & { unit: string }) {
  const own = useMemo(() => releases(history).filter((release) => release.unit === unit), [history, unit]);
  const drawing = useMemo(
    () =>
      columns({
        label: `${unitName(reg, unit)}，最近 14 天每天上线几次`,
        at: days.map((day) => day.label),
        series: [{ name: '上线', values: perDay(own, days) }],
        height: 150,
        format: (value) => `${String(value)} 次`,
      }),
    [reg, unit, own, days],
  );
  const current = view.units.find((each) => each.unit === unit);
  const entry = unitEntry(reg, unit);
  return (
    <>
      <p>
        现在是 <code>{current?.source == null ? '—' : shortSha(current.source)}</code>
        {current === undefined ? null : `，${compareText(current, view.ci)}`}
        {current?.verified_at == null ? null : `，${formatDayTime(current.verified_at, now)} 核对过`}。
      </p>
      <Chart drawing={drawing} />
      <Rows label="最近的上线">
        {own
          .toReversed()
          .slice(0, 8)
          .map((release) => (
            <Row
              key={release.commit.source}
              title={
                <button
                  type="button"
                  className="link-button"
                  onClick={() => onPick({ kind: 'commit', source: release.commit.source })}
                >
                  {shortSha(release.commit.source)}
                </button>
              }
              aside={
                <span className="small muted">
                  {formatDayTime(new Date(release.at).toISOString(), now)}
                  {release.attempt > 1 ? `，第 ${String(release.attempt)} 次才成功` : null}
                </span>
              }
            />
          ))}
      </Rows>
      {entry === null ? null : (
        <p className="window-links">
          <a href={appHash(entry)}>信号、操作和备份</a>
        </p>
      )}
    </>
  );
}

/** One day's commits, each by how long it took to production. */
function DayWindow({ reg, history, day, onPick }: WindowProps & { day: Day }) {
  const drawing = useMemo(() => {
    const parts = history.commits
      .map((commit) => ({ commit, at: liveAt(commit), merged: commit.merged_at }))
      .filter(({ at }) => at >= day.from && at < day.to)
      .map(({ commit, at, merged }) => {
        const took = merged === null ? null : (at - Date.parse(merged)) / 60_000;
        return {
          name: shortSha(commit.source),
          value: took ?? 0,
          text: took === null ? '合并时间没有记录' : minutes(took),
          sub: commit.units.map((unit) => unitName(reg, unit.unit)).join('、'),
          pick: () => onPick({ kind: 'commit', source: commit.source }),
        };
      });
    return parts.length === 0 ? null : bars({ label: `${day.label} 每次提交从合并到上线用了多久`, parts });
  }, [reg, history, day, onPick]);
  return drawing === null ? <p className="empty">这一天没有上线。</p> : <Chart drawing={drawing} />;
}

export function ReleaseDetail({ pick, onClose, ...rest }: WindowProps & { pick: ReleasePick; onClose: () => void }) {
  const commit = pick.kind === 'commit' ? rest.history.commits.find((each) => each.source === pick.source) : undefined;
  const day = pick.kind === 'day' ? rest.days[pick.index] : undefined;
  const title =
    pick.kind === 'commit'
      ? `提交 ${shortSha(pick.source)}`
      : pick.kind === 'unit'
        ? unitName(rest.reg, pick.unit)
        : `${day?.label ?? ''} 的上线`;
  return (
    <Detail title={title} onClose={onClose}>
      {commit === undefined ? null : <CommitWindow {...rest} commit={commit} />}
      {pick.kind === 'unit' ? <UnitWindow {...rest} unit={pick.unit} /> : null}
      {day === undefined ? null : <DayWindow {...rest} day={day} />}
    </Detail>
  );
}
