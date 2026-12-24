import type { GtdReport } from '@ziyixi/proto/tasks/ui/v1/gtd_pb';
import { LOCALE } from '../dates';
import { GTD_METRICS, GTD_METRIC_TITLES, type GtdMetric, type GtdView } from '../ui-spec';
import { loggedTime } from './model';

type Figure = { value: string; done?: number; total?: number };

function figure(key: GtdMetric, report: GtdReport): Figure {
  const count = (value: number) => value.toLocaleString(LOCALE);
  switch (key) {
    case 'planned-tasks': {
      // Without the period's plan history there is no count to show, not a zero.
      if (report.plannedTaskCount === undefined) return { value: '—' };
      const done = report.completedPlannedTaskCount ?? 0;
      return { value: count(done), done, total: report.plannedTaskCount };
    }
    case 'planned-steps':
      return {
        value: count(report.completedPlannedStepCount),
        done: report.completedPlannedStepCount,
        total: report.plannedStepCount,
      };
    case 'tasks-completed':
      return { value: count(report.taskCompletionCount) };
    case 'steps-completed':
      return { value: count(report.stepCompletionCount) };
    case 'routines':
      return { value: count(report.routineCompletionCount) };
    case 'recorded':
      return { value: loggedTime(report.recordedSeconds) };
    case 'routine-time':
      return { value: loggedTime(report.routineRecordedSeconds) };
    case 'work':
      return { value: loggedTime(report.workSeconds) };
    case 'personal':
      return { value: loggedTime(report.personalSeconds) };
  }
}

// ui: gtd/metrics
/**
 * A view's figures in one paper card with hairlines between them, in the order both clients share. A planned count
 * reads "n of m" with a bar when anything was planned; with no plan history it is a dash.
 */
export function MetricStrip({ report, view }: { report: GtdReport; view: GtdView }) {
  return (
    <dl className="gtd-metrics" aria-label={view === 'time' ? 'Recorded time totals' : 'Completion totals'}>
      {GTD_METRICS[view].map((key) => {
        const title = GTD_METRIC_TITLES[key];
        const { value, done, total } = figure(key, report);
        return (
          <div className="gtd-metric" key={key}>
            <dt>{title}</dt>
            <dd>
              {value}
              {total !== undefined && <span>of {total.toLocaleString(LOCALE)}</span>}
            </dd>
            {total !== undefined && total > 0 && (
              <progress value={done} max={total} aria-label={`${title} completion`} />
            )}
          </div>
        );
      })}
    </dl>
  );
}

export function CompletionMetrics({ report, view }: { report: GtdReport; view: 'overview' | 'completion' }) {
  return (
    <>
      <MetricStrip report={report} view={view} />
      {report.unclassifiedCompletionCount > 0 && (
        <p className="gtd-note">
          {report.unclassifiedCompletionCount} older completions have no task properties and are not assigned a type.
        </p>
      )}
    </>
  );
}
