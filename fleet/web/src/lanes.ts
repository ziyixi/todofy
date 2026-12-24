/** Who was running: the lanes under the load, from the job runs, the services' own load, the releases and the trouble. */
import type { Colour, TimelineLane, TimelineRun, MatrixCell } from '@ziyixi/ui-charts';
import type { Change } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_wire';
import type { JobRun, Release } from '@ziyixi/proto/fleet/ui/v1/history_wire';
import { cores, span, time } from './format.ts';
import type { Grid } from './metrics.ts';
import { appTitle, changeWords, failureWords, isRoutine, jobKind, partTitle, UNLABELLED } from './names.ts';
import { DAY, stepAt, sumOf, type Run, type ServerApp } from './server.ts';

const ms = (value: string | null | undefined): number | null => {
  const at = Date.parse(value ?? '');
  return Number.isFinite(at) ? at : null;
};

/** The owner API's runs; one without a readable start is left out. */
export function toRuns(rows: readonly JobRun[] | undefined): Run[] {
  return (rows ?? []).flatMap((row) => {
    const from = ms(row.schedule_time);
    const job = /^jobs\/([^/]+)\/runs\//.exec(row.name ?? '')?.[1];
    if (from === null || job === undefined || row.state === undefined) return [];
    const failure = row.failure ?? null;
    const state = row.state === 'running' && failure !== null ? 'retrying' : row.state;
    return [{ job, from, to: ms(row.end_time), state, failure, exitCode: row.exit_code ?? null }];
  });
}

const OUTCOMES: Readonly<Record<Run['state'], string>> = {
  running: '还在跑',
  retrying: '还没做成，会接着试',
  succeeded: '成功',
  failed: '失败',
  unseen: '没有看到结果',
};
/** Whether its job gave up on it: a failure without an end, as the time of giving up is no length of a run. */
export const isGivenUp = (run: Run): boolean => run.state === 'failed' && run.to === null;
export const outcome = (run: Run): string => (isGivenUp(run) ? '放弃了' : OUTCOMES[run.state]);

/** A run on a lane: a bar as long as it took, a diamond when it or its last try failed, a pale dot for an unseen end. */
export function runMark(
  run: Run,
  { title, colour, now, pick }: { title: string; colour: Colour; now: number; pick: () => void },
): TimelineRun {
  const reason = failureWords(run.failure, run.exitCode);
  const took = run.to === null ? [] : [{ name: '用时', value: span(run.to - run.from) }];
  const tip = {
    title,
    rows: [
      { name: '开始', value: time(new Date(run.from).toISOString()) },
      ...took,
      { name: '结果', value: outcome(run) },
    ],
    ...(reason === null ? {} : { note: reason }),
  };
  if (run.state === 'failed') return { from: run.from, to: run.from, colour: 'danger', shape: 'diamond', tip, pick };
  if (run.state === 'retrying') return { from: run.from, to: run.from, colour: 'warn', shape: 'diamond', tip, pick };
  if (run.state === 'unseen') return { from: run.from, to: run.from, colour: 'neutral', size: 3, tip, pick };
  return { from: run.from, to: run.to ?? now, colour, tip, pick };
}

/** A service counts as busy from a quarter of a core on; a step's gap inside a stretch does not split it. */
export const BUSY_CORES = 0.25;

export function busySpans(
  grid: Grid,
  values: readonly (number | null)[],
): { from: number; to: number; peak: number }[] {
  const out: { from: number; to: number; peak: number }[] = [];
  const width = grid.stepSeconds * 1000;
  values.forEach((value, index) => {
    if (value === null || value < BUSY_CORES) return;
    const from = stepAt(grid, index);
    const last = out.at(-1);
    if (last && from - last.to <= width) {
      last.to = from + width;
      last.peak = Math.max(last.peak, value);
    } else out.push({ from, to: from + width, peak: value });
  });
  return out;
}

/** What was wrong, from the change log: each code from the report that showed it to the one that did not. */
export function troubles(changes: readonly Change[] | undefined, from: number, to: number) {
  const out: { code: string; from: number; to: number }[] = [];
  const began = new Map<string, number>();
  const push = (code: string, start: number, end: number): void => {
    if (!isRoutine(code) && end >= from && start <= to) out.push({ code, from: Math.max(from, start), to: end });
  };
  for (const change of (changes ?? []).toReversed()) {
    const at = ms(change.observation_time);
    const code = change.code ?? '';
    if (at === null) continue;
    if (code.startsWith('resolved_')) {
      const ended = code.slice('resolved_'.length);
      // Without its beginning in the log, it began before the log's oldest line.
      push(ended, began.get(ended) ?? from, at);
      began.delete(ended);
    } else began.set(code, at);
  }
  for (const [code, at] of began) push(code, at, to);
  return out;
}

export interface LaneSource {
  readonly apps: readonly ServerApp[];
  readonly runs: readonly Run[];
  readonly grid: Grid | null;
  readonly changes: readonly Change[] | undefined;
  readonly releases: readonly Release[] | undefined;
  readonly from: number;
  readonly to: number;
  readonly openJob: (key: string) => void;
  readonly openApp: (id: string) => void;
  readonly openReleases: () => void;
  readonly openHost: () => void;
  readonly openServices: () => void;
}

const times = (runs: readonly Run[]): string => {
  const failed = runs.filter((run) => run.state === 'failed').length;
  const total = String(runs.length);
  return failed === 0 ? `${total} 次` : `${String(failed)}/${total} 失败`;
};

function jobRuns(source: LaneSource, app: ServerApp, keys: readonly string[], colour: Colour): TimelineRun[] {
  return source.runs
    .filter((run) => keys.includes(run.job))
    .map((run) =>
      runMark(run, {
        title: `${app.name} · ${partTitle(run.job, app.id)}`,
        colour,
        now: source.to,
        pick: () => source.openJob(run.job),
      }),
    );
}

function appLane(source: LaneSource, app: ServerApp): TimelineLane {
  const keys = app.jobs.map((item) => item.workload_key).filter((key) => jobKind(key) === 'work');
  const own = source.runs.filter((run) => keys.includes(run.job));
  const services = app.services.map((item) => item.workload_key);
  const busy = source.grid === null ? [] : busySpans(source.grid, sumOf(source.grid, 'workload_cpu_cores', services));
  const spans = busy.map((each) => ({
    from: each.from,
    to: each.to,
    colour: app.colour,
    tip: {
      title: `${app.name} · 服务在忙`,
      rows: [
        { name: '时长', value: span(each.to - each.from) },
        { name: '最高', value: cores(each.peak) },
      ],
    },
    pick: () => source.openApp(app.id),
  }));
  return {
    name: app.name,
    runs: [...spans, ...jobRuns(source, app, keys, app.colour)],
    note: own.length > 0 ? times(own) : spans.length > 0 ? `忙 ${String(spans.length)} 段` : '一直安静',
    pick: () => source.openApp(app.id),
  };
}

/** The jobs of one kind over every app (backups, restore drills) share a lane, each in its app's colour. */
function kindLane(source: LaneSource, name: string, kind: 'backup' | 'drill'): TimelineLane | null {
  const own = source.runs.filter((run) => jobKind(run.job) === kind);
  const marks = source.apps.flatMap((app) =>
    jobRuns(
      source,
      app,
      app.jobs.map((item) => item.workload_key).filter((key) => jobKind(key) === kind),
      app.colour,
    ),
  );
  return marks.length === 0 ? null : { name, runs: marks, note: times(own) };
}

function releaseLane(source: LaneSource): TimelineLane | null {
  const seen = (source.releases ?? []).flatMap((row) => {
    const at = ms(row.observation_time);
    return at !== null && at >= source.from && at <= source.to ? [{ ...row, at }] : [];
  });
  // A workload's oldest row is what ran when the record began, not a release.
  const marks = seen.filter((row) => !isFirst(source.releases ?? [], row));
  if (marks.length === 0) return null;
  return {
    name: '发布',
    note: `${String(marks.length)} 次`,
    pick: source.openReleases,
    runs: marks.map((row) => ({
      from: row.at,
      to: row.at,
      colour: 'neutral',
      tip: {
        title: `发布 ${appTitle(row.workload ?? UNLABELLED)}`,
        rows: [
          { name: '看到新版本', value: time(row.observation_time) },
          { name: '提交', value: (row.source_sha ?? '').slice(0, 7) },
        ],
      },
      pick: source.openReleases,
    })),
  };
}

/** Whether `row` is the oldest one listed of its workload. */
export function isFirst(releases: readonly Release[], row: Release): boolean {
  const last = releases.findLast((each) => each.workload === row.workload);
  return last?.observation_time === row.observation_time;
}

function troubleLane(source: LaneSource): TimelineLane | null {
  const found = troubles(source.changes, source.from, source.to);
  if (found.length === 0) return null;
  return {
    name: '异常',
    note: `${String(found.length)} 段`,
    pick: source.openHost,
    runs: found.map((each) => ({
      from: each.from,
      to: each.to,
      colour: 'warn',
      tip: { title: changeWords(each.code), rows: [{ name: '持续', value: span(each.to - each.from) }] },
      pick: source.openHost,
    })),
  };
}

/** One lane per app that did something in the window, one for all the quiet ones, then what the apps share. */
export function serverLanes(source: LaneSource): TimelineLane[] {
  const lanes = source.apps.map((app) => appLane(source, app));
  const quiet = lanes.filter((lane) => lane.runs.length === 0);
  const rest: TimelineLane = {
    name: `其余 ${String(quiet.length)} 个`,
    runs: [],
    note: '一直安静',
    pick: source.openServices,
  };
  const shared = [
    kindLane(source, '备份', 'backup'),
    kindLane(source, '恢复演练', 'drill'),
    releaseLane(source),
    troubleLane(source),
  ];
  return [
    ...lanes.filter((lane) => lane.runs.length > 0),
    ...(quiet.length > 1 ? [rest] : quiet),
    ...shared.filter((lane) => lane !== null),
  ];
}

/** The local calendar days up to `now`, oldest first, as their midnights. */
export function lastDays(now: number, days: number): number[] {
  const today = new Date(now);
  return Array.from({ length: days }, (_, index) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1 - index)).getTime(),
  );
}

/**
 * One job's cell per day: how its runs of that day went, and "no record" before its first recorded run, or before
 * `since`, where its own record goes back further than `runs`.
 */
export function dayCells(runs: readonly Run[], days: readonly number[], since = Infinity): MatrixCell[] {
  const first = Math.min(since, ...runs.map((run) => run.from));
  return days.map((day, index) => {
    const end = days[index + 1] ?? day + DAY;
    const own = runs.filter((run) => run.from >= day && run.from < end);
    if (own.length === 0) return { state: end <= first ? 'unknown' : 'idle' };
    const good = own.filter((run) => run.state === 'succeeded').length;
    const failed = own.filter((run) => run.state === 'failed').length;
    const open = own.filter((run) => run.state === 'retrying').length;
    const total = `${String(own.length)} 次`;
    if (failed > 0) return { state: good === 0 ? 'danger' : 'warn', text: `${total}，${String(failed)} 次失败` };
    if (open > 0) return { state: 'warn', text: `${total}，${String(open)} 次还没做成` };
    return { state: 'ok', text: good === own.length ? `${total}，都成功` : `${total}，看到 ${String(good)} 次成功` };
  });
}
