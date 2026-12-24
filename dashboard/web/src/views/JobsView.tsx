import {
  bars,
  clock,
  monthDay,
  timeline,
  type Colour,
  type Share,
  type TimelineLane,
  type TimelineRun,
} from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Facts as Line, Legend, Panel, DetailRows } from '@ziyixi/ui-charts/react';
import { useMemo, useState } from 'react';
import type { DeclaredJob } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';
import { useJobOverview } from '../api/queries';
import { PageUnread, ReadAgain, usePageAge } from '../components/PageRead';
import { Empty, Fact, Facts, Pill, Time } from '../components/ui';
import {
  everyText,
  keptSince,
  nextOf,
  reasonText,
  recordsReadAt,
  RUN_WORDS,
  RUNS_KEPT,
  runsOf,
  standingOf,
  tookText,
  type Run,
  type RunKind,
  type Standing,
} from '../lib/jobs';
import { appHash, domainsOf, entryOf, nameOf, type Reg } from '../lib/registry';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The record of a daily job fills the axis: seven days, and today's times still to come. */
const DAYS_SHOWN = 7;
const TROUBLES_SHOWN = 8;
const LONGEST_SHOWN = 8;

const COLOURS: Readonly<Record<RunKind, Colour>> = {
  ok: 'ok',
  retried: 'warn',
  due: 'neutral',
  running: 1,
  waiting: 'warn',
  failed: 'danger',
};
const LEGEND: readonly RunKind[] = ['ok', 'retried', 'failed'];
const TROUBLES: readonly RunKind[] = ['retried', 'waiting', 'failed'];

interface Row {
  readonly declared: DeclaredJob;
  readonly group: string;
  readonly runs: readonly Run[];
  readonly standing: Standing;
}

/** Every declared job under its application's group, in the groups' order. */
function rowsOf(reg: Reg, jobs: readonly DeclaredJob[]): Row[] {
  const row = (declared: DeclaredJob, group: string): Row => ({
    declared,
    group,
    runs: runsOf(declared),
    standing: standingOf(declared),
  });
  const domains = domainsOf(reg);
  const domainOf = (job: DeclaredJob) => entryOf(reg, job.entry)?.domain;
  const known = domains.flatMap(({ id, name }) =>
    jobs.filter((job) => domainOf(job) === id).map((job) => row(job, name)),
  );
  const rest = jobs.filter((job) => !domains.some(({ id }) => id === domainOf(job)));
  return [...known, ...rest.map((job) => row(job, '其他'))];
}

const at = (ms: number): string => `${monthDay(ms)} ${clock(ms)}`;

/** How a run went, in one line. */
function runWords({ kind, tries, took, reason }: Run): string {
  const parts = [RUN_WORDS[kind]];
  if (took !== null && kind === 'ok') parts.push(`用了 ${tookText(took)}`);
  if (tries > 1) parts.push(`试了 ${String(tries)} 次`);
  if (reason !== null) parts.push(reasonText(reason));
  return parts.join('，');
}

function markOf(run: Run, title: string, pick: () => void): TimelineRun {
  const colour = COLOURS[run.kind];
  return {
    from: run.due,
    to: run.due,
    colour,
    size: 5,
    shape: run.kind === 'failed' ? 'diamond' : 'dot',
    tip: { title: `${title} ${at(run.due)}`, rows: [{ name: '结果', value: runWords(run), colour }] },
    pick,
  };
}

/** The part of the axis whose runs a job's record no longer holds: a band, so that it does not read as not run. */
function goneOf(declared: DeclaredJob, from: number, pick: () => void): TimelineRun[] {
  const since = keptSince(declared);
  if (since === null || since <= from) return [];
  const rows = [{ name: at(since), value: `这以前的没有保留，只留最近 ${String(RUNS_KEPT)} 次` }];
  return [{ from, to: since, colour: 'quiet', tip: { title: declared.title, rows }, pick }];
}

function laneOf({ declared, group, runs, standing }: Row, from: number, to: number, pick: () => void): TimelineLane {
  const next = nextOf(declared);
  const coming: TimelineRun[] =
    next === null || next > to
      ? []
      : [{ from: next, to: next, colour: 'neutral', size: 3.5, tip: { title: `下一次 ${at(next)}` }, pick }];
  return {
    name: declared.title,
    group,
    note: standing.tone === 'ok' && next !== null ? `下次 ${clock(next)}` : standing.label,
    pick,
    runs: [
      ...goneOf(declared, from, pick),
      ...runs.filter((run) => run.due >= from).map((run) => markOf(run, declared.title, pick)),
      ...coming,
    ],
  };
}

type Open = (job: string) => void;

/** Every job on one time axis: each scheduled time by how it ended. `now` is when the records were read. */
function RunsPanel({ rows, now, open }: { rows: readonly Row[]; now: number; open: Open }) {
  const drawing = useMemo(() => {
    const [from, to] = [now - DAYS_SHOWN * DAY_MS, now + DAY_MS];
    return timeline({
      label: '每个后台任务最近几次',
      from,
      to,
      laneHeight: 25,
      lanes: rows.map((row) => laneOf(row, from, to, () => open(row.declared.id))),
    });
  }, [rows, now, open]);
  const cut = rows.some(({ declared }) => (keptSince(declared) ?? 0) > now - DAYS_SHOWN * DAY_MS);
  return (
    <Panel
      title="最近 7 天跑得怎样"
      note="一个点是一次该跑的时间，点开看这个任务最近几次"
      aside={
        <Legend
          items={[
            ...LEGEND.map((kind) => ({ name: RUN_WORDS[kind], colour: COLOURS[kind] })),
            { name: '下一次', colour: 'neutral' },
            ...(cut ? [{ name: '更早的没有保留', colour: 'quiet' as const }] : []),
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}

/** The last run of each job that needed one try, against what a try may take, the nearest to it first. */
function TookPanel({ rows, open }: { rows: readonly Row[]; open: Open }) {
  const parts = useMemo(
    () =>
      rows
        .flatMap(({ declared, runs }): Share[] => {
          const took = runs.findLast((run) => run.kind === 'ok')?.took ?? null;
          if (took === null) return [];
          const share = took / (declared.timeout_minutes * MINUTE_MS);
          return [
            {
              name: declared.title,
              value: share,
              fill: Math.min(1, share),
              text: tookText(took),
              sub: `最多 ${tookText(declared.timeout_minutes * MINUTE_MS)}`,
              pick: () => open(declared.id),
            },
          ];
        })
        .toSorted((a, b) => b.value - a.value)
        .slice(0, LONGEST_SHOWN),
    [rows, open],
  );
  const drawing = useMemo(() => bars({ label: '上一次用了多久', parts }), [parts]);
  return (
    <Panel title="上一次用了多久" note="条满了就是到了一次能用的时间" span={6}>
      {parts.length === 0 ? <Empty>还没有做完的</Empty> : <Chart drawing={drawing} />}
    </Panel>
  );
}

/** The runs that were not done at the first try, the newest first. */
function TroublePanel({ rows }: { rows: readonly Row[] }) {
  const troubles = rows
    .flatMap(({ declared, runs }) =>
      runs
        .filter((run) => TROUBLES.includes(run.kind))
        .map((run) => ({ due: run.due, text: `${declared.title} ${at(run.due)}`, words: runWords(run) })),
    )
    .toSorted((a, b) => b.due - a.due)
    .slice(0, TROUBLES_SHOWN);
  return (
    <Panel title="不顺利的几次" note={`没有一次就做完的；每个任务只留最近 ${String(RUNS_KEPT)} 次`} span={6}>
      {troubles.length === 0 ? (
        <Empty>留着的每次都一次做完</Empty>
      ) : (
        <DetailRows items={troubles.map(({ text, words }) => [text, words] as const)} />
      )}
    </Panel>
  );
}

function JobWindow({ row, reg, now, onClose }: { row: Row; reg: Reg; now: Date; onClose: () => void }) {
  const { declared, runs, standing } = row;
  const { entry, title, job } = declared;
  const done = runs.findLast((run) => run.kind === 'ok' || run.kind === 'retried');
  return (
    <Detail title={title} onClose={onClose}>
      <p>
        <Pill tone={standing.tone}>{standing.label}</Pill>
      </p>
      <Facts>
        <Fact label="什么时候跑">{everyText(declared)}</Fact>
        <Fact label="下一次">
          {job?.next_run_time === undefined ? '不知道' : <Time iso={job.next_run_time} now={now} />}
        </Fact>
        <Fact label="上次做完">
          {done?.ended == null ? '没有记录' : <Time iso={new Date(done.ended).toISOString()} now={now} />}
        </Fact>
        <Fact label="一次最多">{tookText(declared.timeout_minutes * MINUTE_MS)}</Fact>
        <Fact label="没做成会一直补到">{`到点后 ${String(declared.give_up_hours)} 小时`}</Fact>
      </Facts>
      {runs.length === 0 ? null : (
        <DetailRows items={runs.toReversed().map((run) => [at(run.due), runWords(run)] as const)} />
      )}
      {job === undefined ? <p className="small muted">这个应用还没有把任务的记录报给这里。</p> : null}
      <p className="small">
        <a href={appHash(entry)}>{nameOf(reg, entry)} 的应用页 →</a>
      </p>
    </Detail>
  );
}

const named = (rows: readonly Row[]): string =>
  rows.length === 0 ? '没有' : rows.map(({ declared }) => declared.title).join('、');

/**
 * 后台任务 `#/jobs` (docs/design.md "Home's pages"): every scheduled job the applications declare (docs/jobs.md) with the
 * record its application keeps of it, on one time axis. A job without a record is shown as such. The assistant's own
 * scheduled tasks are another set, on 定时任务.
 */
export function JobsView({ registry, now }: { registry: Reg; now: Date }) {
  const query = useJobOverview();
  const [picked, setPicked] = useState<string | null>(null);
  const rows = useMemo(() => rowsOf(registry, query.data?.jobs ?? []), [registry, query.data]);
  const self = registry.entries.find((entry) => entry.status_type === 'self')?.id;
  const readAt = recordsReadAt(query.data?.jobs ?? [], self);
  usePageAge(readAt);
  if (query.data === undefined) return <PageUnread query={query} failed="读不到后台任务的记录" />;
  const row = rows.find(({ declared }) => declared.id === picked);
  const unseen = rows.filter(({ declared }) => declared.job === undefined);
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">后台任务</h1>
      <ReadAgain query={query} at={readAt ?? query.dataUpdatedAt} now={now} />
      <Line
        items={[
          { name: '任务', value: `${String(rows.length)} 个` },
          { name: '晚了', value: named(rows.filter(({ declared }) => declared.job?.late === true)) },
          ...(unseen.length === 0 ? [] : [{ name: '看不到记录', value: named(unseen) }]),
        ]}
      />
      <Board>
        <RunsPanel rows={rows} now={query.dataUpdatedAt} open={setPicked} />
        <TookPanel rows={rows} open={setPicked} />
        <TroublePanel rows={rows} />
      </Board>
      {row === undefined ? null : <JobWindow row={row} reg={registry} now={now} onClose={() => setPicked(null)} />}
    </div>
  );
}
