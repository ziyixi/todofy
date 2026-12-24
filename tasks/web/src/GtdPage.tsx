import { useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { Select } from '@ziyixi/ui-kit';
import type { GtdReport } from '@ziyixi/proto/tasks/ui/v1/gtd_pb';
import { addDays, planningWeekStart, monthStart } from '@ziyixi/planning-ui/domain';
import { api } from './api';
import { useLatestRead } from './useLatestRead';
import { todayDate } from './dates';
import { GtdOverview, GtdCompletion } from './gtd/GtdCompletion';
import { GtdTime } from './gtd/GtdTime';
import { periodAnchor, useGtdChoice } from './gtd/choice';
import { dateRangeLabel, reportRange, type GtdPeriod, type GtdTab } from './gtd/model';
import './gtd.css';

const GTD_AREAS = [
  { value: '', label: 'All areas' },
  { value: 'work', label: 'Work' },
  { value: 'personal', label: 'Personal' },
];

const TABS: readonly GtdTab[] = ['overview', 'completion', 'time'];
const TITLES: Record<GtdTab, string> = {
  overview: 'Overview',
  completion: 'Completion',
  time: 'Time',
};

// feature: gtd.report
/** Execution review. Changing tabs reuses the same bounded period read. */
export default function GtdPage({
  selectedTab,
  timeZone,
  refreshRevision,
  onOpenTask,
  onOpenDay,
}: {
  selectedTab: string;
  timeZone: string;
  refreshRevision: number;
  onOpenTask: (id: string) => void;
  onOpenDay: (day: string) => void;
}) {
  const tab: GtdTab = TABS.includes(selectedTab as GtdTab) ? (selectedTab as GtdTab) : 'overview';
  const [{ period, anchor, area }, choose] = useGtdChoice();
  const [report, setReport] = useState<GtdReport>();
  const today = report?.today || todayDate(new Date(), timeZone || undefined);
  const date = anchor || today;
  const [startDay, endDay] = reportRange(period, date);
  const key = `${startDay}/${endDay}/${area}`;
  const shownKey = report && `${report.startDay}/${report.endDay}/${report.area}`;
  const {
    loading,
    error,
    run: read,
  } = useLatestRead({
    deps: [startDay, endDay, area, refreshRevision],
    read: () => api.getGtdReport({ name: 'gtdReport', startDay, endDay, area }),
    settle: setReport,
  });

  function move(direction: number) {
    const day = period === 'week' ? addDays(date, direction * 7) : monthStart(date, direction);
    choose({ anchor: periodAnchor(period, day, today) });
  }
  const thisPeriod =
    period === 'week' ? planningWeekStart(today) === startDay : today.slice(0, 7) === startDay.slice(0, 7);
  return (
    <section className="gtd-page" aria-label="GTD progress and time">
      <header className="view-header">
        <div>
          <h1>GTD</h1>
          <p className="view-subtitle">Progress &amp; time</p>
        </div>
        <button
          className="icon-button view-refresh"
          aria-label="Refresh GTD"
          disabled={loading}
          onClick={() => void read()}
        >
          <RefreshCw size={17} />
        </button>
      </header>
      <div className="gtd-tabs" role="tablist" aria-label="GTD views">
        {TABS.map((value) => (
          <a
            key={value}
            role="tab"
            id={`gtd-tab-${value}`}
            aria-controls="gtd-panel"
            aria-selected={tab === value}
            href={`#/gtd/${value}`}
          >
            {TITLES[value]}
          </a>
        ))}
      </div>
      <GtdToolbar
        period={period}
        setPeriod={(value) => choose({ period: value })}
        area={area}
        setArea={(value) => choose({ area: value })}
        range={[startDay, endDay]}
        move={move}
        today={thisPeriod ? undefined : () => choose({ anchor: '' })}
      />
      {error && (
        <p className="error-message" role="alert">
          {error}
          <button className="text-button" onClick={() => void read()}>
            Retry
          </button>
        </p>
      )}
      {!report && loading && (
        <p className="loading-state" role="status">
          Loading progress and time…
        </p>
      )}
      {report && (shownKey === key || loading) && (
        <GtdPanel
          tab={tab}
          report={report}
          period={period}
          loading={loading}
          stale={shownKey !== key}
          onOpenTask={onOpenTask}
          onOpenDay={onOpenDay}
        />
      )}
    </section>
  );
}

/** The period's dates with Previous, Next and Today, the week or month, and the area. */
function GtdToolbar({
  period,
  setPeriod,
  area,
  setArea,
  range,
  move,
  today,
}: {
  period: GtdPeriod;
  setPeriod: (period: GtdPeriod) => void;
  area: string;
  setArea: (area: string) => void;
  range: readonly [string, string];
  move: (direction: number) => void;
  /** Back to the period that holds today; absent while it is shown. */
  today?: () => void;
}) {
  return (
    <div className="gtd-toolbar">
      <nav className="gtd-date-nav" aria-label="GTD date range">
        <button className="icon-button" aria-label={`Previous ${period}`} onClick={() => move(-1)}>
          <ChevronLeft size={18} />
        </button>
        <span>{dateRangeLabel(range[0], range[1], period)}</span>
        <button className="icon-button" aria-label={`Next ${period}`} onClick={() => move(1)}>
          <ChevronRight size={18} />
        </button>
        {today && (
          <button className="text-button" onClick={today}>
            Today
          </button>
        )}
      </nav>
      <div className="gtd-controls">
        <div className="gtd-period" role="group" aria-label="GTD period">
          {(['week', 'month'] as const).map((value) => (
            <button key={value} aria-pressed={period === value} onClick={() => setPeriod(value)}>
              {value === 'week' ? 'Week' : 'Month'}
            </button>
          ))}
        </div>
        <Select label="GTD area" size="s" value={area} options={GTD_AREAS} onChange={setArea} />
      </div>
    </div>
  );
}

/** The tab's view of the report; dimmed and inert while a read for another period or area is on its way. */
function GtdPanel({
  tab,
  report,
  period,
  loading,
  stale,
  onOpenTask,
  onOpenDay,
}: {
  tab: GtdTab;
  report: GtdReport;
  period: GtdPeriod;
  loading: boolean;
  /** The report is for another period or area than the one chosen. */
  stale: boolean;
  onOpenTask: (id: string) => void;
  onOpenDay: (day: string) => void;
}) {
  return (
    <div
      id="gtd-panel"
      className={`gtd-panel${loading && stale ? ' is-loading' : ''}`}
      role="tabpanel"
      aria-labelledby={`gtd-tab-${tab}`}
      aria-busy={loading}
      inert={stale || undefined}
    >
      {tab === 'overview' && <GtdOverview report={report} period={period} onOpenTask={onOpenTask} />}
      {tab === 'completion' && <GtdCompletion report={report} period={period} onOpenTask={onOpenTask} />}
      {tab === 'time' && <GtdTime report={report} period={period} onOpenDay={onOpenDay} onOpenTask={onOpenTask} />}
    </div>
  );
}
