import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { Link } from 'react-router';
import type { AttemptCounts } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import type { SummarizeDeliveryAttemptsResponse } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { Chart, Detail, Legend } from '@ziyixi/ui-charts/react';
import { LinkButton } from '@ziyixi/ui-kit';
import { timeOf } from '../api/client';
import { attemptColumns, attemptLegend } from '../components/attemptCharts';
import { ATTEMPT_RESULTS, countOf, resultLabel } from '../components/attemptResults';
import { bucketLabel, drilldown, statsQuery, type Window } from '../components/attemptWindow';
import { ErrorState, Loading } from '../components/UI';

/** The open window: a date of the page's zone, or one hour of it by the instant it began. */
export interface Opened {
  readonly day: string;
  readonly hour: string | null;
}

function Results({ counts, from, to }: { counts: AttemptCounts | undefined; from: string; to: string }) {
  return (
    <dl className="attempt-results">
      {ATTEMPT_RESULTS.map((result) => {
        const count = countOf(counts, result);
        return (
          <div key={result} className="attempt-result">
            <dt>{resultLabel(result)}</dt>
            <dd>
              {count === 0 ? (
                '0 次'
              ) : (
                <Link
                  className="attempt-result-link"
                  to={drilldown(result, from, to)}
                  aria-label={`${resultLabel(result)} ${count} 次，看是哪些信`}
                >
                  {count} 次 <ArrowRight size={14} />
                </Link>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function DayHours({
  stats,
  hour,
  onHour,
}: {
  stats: SummarizeDeliveryAttemptsResponse;
  hour: string | null;
  onHour: (hour: string | null) => void;
}) {
  const at = hour === null ? NaN : Date.parse(hour);
  const selected = stats.buckets.findIndex((each) => Date.parse(timeOf(each.startTime) ?? '') === at);
  const drawing = useMemo(
    () =>
      attemptColumns(stats, {
        height: 200,
        oneDay: true,
        selected,
        pick: (index) => onHour(index === selected ? null : timeOf(stats.buckets[index]?.startTime)),
      }),
    [stats, selected, onHour],
  );
  const open = stats.buckets[selected];
  const range = open ?? stats;
  return (
    <>
      <Legend items={attemptLegend(stats.totals)} />
      <Chart drawing={drawing} />
      <h3>
        {open === undefined ? '这一整天' : bucketLabel(timeOf(open.startTime) ?? '', 'hour', stats.timeZone, true)}
        {open !== undefined && <LinkButton onClick={() => onHour(null)}>看一整天</LinkButton>}
      </h3>
      <Results
        counts={open === undefined ? stats.totals : open.counts}
        from={timeOf(range.startTime) ?? ''}
        to={timeOf(range.endTime) ?? ''}
      />
    </>
  );
}

/** One date's attempts by hour, and the deliveries behind each number. */
export function AttemptDetail({
  opened,
  window,
  onHour,
  onClose,
}: {
  opened: Opened;
  window: Window;
  onHour: (hour: string | null) => void;
  onClose: () => void;
}) {
  const stats = useQuery(statsQuery(window));
  const [, month, day] = opened.day.split('-').map(Number);
  return (
    <Detail title={`${month} 月 ${day} 日的投递`} onClose={onClose}>
      {stats.isPending ? (
        <Loading label="正在读取投递统计…" />
      ) : stats.isError ? (
        <ErrorState error={stats.error} retry={() => void stats.refetch()} />
      ) : (
        <DayHours stats={stats.data} hour={opened.hour} onHour={onHour} />
      )}
      <p className="muted small">
        按尝试计数：同一封信可能试几次。成功是目标返回 2xx、已经接手，不表示它后面的事都办完了。连接测试不算在内。
      </p>
    </Detail>
  );
}
