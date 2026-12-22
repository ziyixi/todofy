/**
 * The one detail window of the 模型 page: a chart first, then who, why and the costliest requests. A pick inside it
 * opens the next thing in the same window. What the summary does not hold is read once when it opens.
 */
import { useQuery } from '@tanstack/react-query';
import { count } from '@ziyixi/ui-charts';
import { Chart, Detail, StateMark } from '@ziyixi/ui-charts/react';
import { useMemo, type ReactNode } from 'react';
import type { RequestRecord, UsageBucket, UsageDetail } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import type { DetailQuery, RouterApi } from './api';
import { Failure, Loading } from './components';
import {
  budgetBars,
  callBars,
  calls,
  daily,
  dayName,
  failureBars,
  featureBars,
  hourly,
  shareBars,
  speedLines,
  type View,
} from './drawings';
import { count as exactly, dollars, percent, providerLabel, seconds, time } from './format';
import { closeOpened, openThing, type Kind, type Opened } from './opened';
import { addUp, DAY, monthBuckets, type Split } from './usage';

interface Shown {
  api: RouterApi;
  view: View;
  id: string;
}

/** The other side's parts: the models of a caller, the callers of a model, either of a day. */
function Shares({
  view,
  buckets,
  split,
  label,
}: {
  view: View;
  buckets: readonly UsageBucket[];
  split: Split;
  label: string;
}) {
  const drawing = useMemo(() => shareBars(view, buckets, split, label), [view, buckets, split, label]);
  return (
    <>
      <h3>{label}</h3>
      <Chart drawing={drawing} />
    </>
  );
}

/** What each UTC day cost; the number of calls when nothing in it has a price. */
function Daily({ view, buckets, split }: { view: View; buckets: readonly UsageBucket[]; split: Split }) {
  const measure = addUp(buckets).cost > 0 ? 'cost' : 'calls';
  const label = measure === 'cost' ? '每天的费用' : '每天的调用次数';
  const drawing = useMemo(
    () => daily(view, buckets, { label, split, measure }),
    [view, buckets, label, split, measure],
  );
  return (
    <>
      <h3>{label}</h3>
      <Chart drawing={drawing} />
    </>
  );
}

/** One UTC day by the hour, in the reader's clock. */
function Hourly({ view, day, buckets }: { view: View; day: number; buckets: readonly UsageBucket[] }) {
  const measure = addUp(buckets).cost > 0 ? 'cost' : 'calls';
  const label = measure === 'cost' ? '每小时的费用' : '每小时的调用次数';
  const drawing = useMemo(
    () => hourly(view, buckets, { label, split: 'app', measure, day }),
    [view, buckets, label, measure, day],
  );
  return (
    <>
      <h3>{label}</h3>
      <Chart drawing={drawing} />
    </>
  );
}

function useDetail(api: RouterApi, query: DetailQuery) {
  return useQuery({
    queryKey: ['router-usage', 'detail', query.from, query.to, query.app, query.model],
    queryFn: () => api.getUsageDetail(query),
  });
}

/** What the window shows below its first chart, once it is read. */
function Read({
  detail,
  children,
}: {
  detail: ReturnType<typeof useDetail>;
  children: (read: UsageDetail) => ReactNode;
}) {
  if (detail.isPending) return <Loading>正在读取细节…</Loading>;
  if (detail.error) return <Failure error={detail.error} retry={() => void detail.refetch()} />;
  return children(detail.data);
}

function Failures({ read }: { read: UsageDetail }) {
  const drawing = useMemo(() => failureBars(read.failures ?? []), [read]);
  return (
    <>
      <h3>为什么失败</h3>
      {read.failures?.length ? <Chart drawing={drawing} /> : <p className="pc-detail-lead">这段时间没有失败。</p>}
    </>
  );
}

/** What a caller's calls were for, once at least one of them says so. */
function Features({ read }: { read: UsageDetail }) {
  const drawing = useMemo(() => featureBars(read.features ?? []), [read]);
  if (!read.features?.some(({ feature }) => feature)) return null;
  return (
    <>
      <h3>用来做什么</h3>
      <Chart drawing={drawing} />
    </>
  );
}

/** An hour of a private caller's calls, or a batch, is one record with many calls. */
function requestWords(record: RequestRecord): string {
  const many = record.call_count ?? 1;
  if (record.batch) return `一批 ${count(many)} 次`;
  if (many > 1) return `这一小时 ${count(many)} 次`;
  return record.duration_ms ? seconds(record.duration_ms) : '1 次';
}

function Costliest({ view, read }: { view: View; read: UsageDetail }) {
  const requests = read.costliest ?? [];
  if (!requests.length) return null;
  return (
    <>
      <h3>最贵的请求</h3>
      <ul className="pc-detail-rows">
        {requests.map((request) => {
          const { name = '', model = '', usage } = request.generation ?? {};
          return (
            <li key={name}>
              <a className="record-link" href={`#/${name}`}>
                {time(request.started_at)} · {view.nameOf('app', request.app ?? '')} · {view.nameOf('model', model)}
              </a>
              <span>{requestWords(request)}</span>
              <span>{dollars(usage?.estimated_cost_microusd ?? 0)}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Tokens({ buckets }: { buckets: readonly UsageBucket[] }) {
  const { input, output, cached, unpriced } = addUp(buckets);
  if (!input && !output) return null;
  return (
    <>
      <h3>token</h3>
      <ul className="pc-detail-rows">
        <li>
          <span>输入</span>
          <span>{input ? `其中缓存 ${percent(cached / input)}` : ''}</span>
          <span>{exactly(input)}</span>
        </li>
        <li>
          <span>输出</span>
          <span>{exactly(output)}</span>
        </li>
        {unpriced > 0 && (
          <li>
            <span>没有费用估算的调用</span>
            <span>{count(unpriced)} 次</span>
          </li>
        )}
      </ul>
    </>
  );
}

/** What one caller or model did, in a sentence. */
function spendWords(view: View, split: Split, id: string, buckets: readonly UsageBucket[]): string {
  const month = addUp(monthBuckets(buckets, view.month.now));
  const words = [`本月 ${calls(month)}`];
  if (month.failures) words.push(`失败 ${count(month.failures)} 次`);
  if (month.cost || !month.subscriptionCalls) words.push(`费用 ${dollars(month.cost)}`);
  if (month.subscriptionCalls) {
    words.push(
      `订阅调用 ${count(month.subscriptionCalls)} 次，按 API 价约值 ${dollars(month.subscriptionValue)}，不另外付费`,
    );
  }
  const budget = split === 'app' ? view.month.callers.find((each) => each.key === id) : undefined;
  if (budget?.used !== undefined) {
    words.push(
      `计入上限 ${dollars(budget.used)} / ${dollars(budget.cap)}，照最近 7 天的速度月底约 ${dollars(budget.forecast ?? 0)}`,
    );
  }
  return `${words.join('；')}。`;
}

/** One caller by model, or one model by caller. */
function PartDetail({ api, view, id, split }: Shown & { split: Split }) {
  const { days } = view.month;
  const across: Split = split === 'app' ? 'model' : 'app';
  const buckets = useMemo(
    () => view.buckets.filter((bucket) => (split === 'app' ? bucket.app : bucket.model) === id),
    [view, split, id],
  );
  const detail = useDetail(api, {
    from: days[0] ?? 0,
    to: (days.at(-1) ?? 0) + DAY,
    ...(split === 'app' ? { app: id } : { model: id }),
  });
  if (!buckets.length) return <p className="pc-detail-lead">最近 {days.length} 天没有调用。</p>;
  return (
    <>
      <p className="pc-detail-lead">
        {spendWords(view, split, id, buckets)}下面各项都是最近 {days.length} 天的。
      </p>
      <Daily view={view} buckets={buckets} split={across} />
      <div className="pc-detail-columns">
        <div>
          <Shares view={view} buckets={buckets} split={across} label={split === 'app' ? '用了哪些模型' : '谁在用'} />
        </div>
        <div>
          <Read detail={detail}>{(read) => <Failures read={read} />}</Read>
        </div>
      </div>
      {split === 'app' && detail.data && <Features read={detail.data} />}
      {detail.data && <Costliest view={view} read={detail.data} />}
      <Tokens buckets={buckets} />
    </>
  );
}

function DayDetail({ api, view, id }: Shown) {
  const day = Date.parse(`${id}T00:00:00Z`);
  const detail = useDetail(api, { from: day, to: day + DAY });
  const buckets = useMemo(() => view.buckets.filter((bucket) => Date.parse(bucket.time ?? '') === day), [view, day]);
  const total = addUp(buckets);
  if (!buckets.length) {
    return <p className="pc-detail-lead">最近 {view.month.days.length} 天里没有这一天的调用。</p>;
  }
  return (
    <>
      <p className="pc-detail-lead">
        {calls(total)}，失败 {count(total.failures)} 次，费用 {dollars(total.cost)}。这一天按 UTC 算，在本地是{' '}
        {dayWords(day)} 到 {dayWords(day + DAY)}。
      </p>
      <Read detail={detail}>{(read) => <Hourly view={view} day={day} buckets={read.buckets ?? []} />}</Read>
      <div className="pc-detail-columns">
        <div>
          <Shares view={view} buckets={buckets} split="app" label="哪些应用" />
        </div>
        <div>
          <Shares view={view} buckets={buckets} split="model" label="哪些模型" />
        </div>
      </div>
      {detail.data && <Costliest view={view} read={detail.data} />}
      {total.failures > 0 && detail.data && <Failures read={detail.data} />}
    </>
  );
}

const dayWords = (at: number): string => time(new Date(at).toISOString());

function Times({ view, read }: { view: View; read: UsageDetail }) {
  const drawing = useMemo(() => speedLines(view, read.speeds ?? []), [view, read]);
  return (
    <>
      <h3>每天的用时</h3>
      {(read.speeds ?? []).some((speed) => speed.median_ms !== undefined) ? (
        <Chart drawing={drawing} />
      ) : (
        <p className="pc-detail-lead">只有批量调用，几小时内完成，不记单次用时。</p>
      )}
    </>
  );
}

/** How long calls took, day by day; of every caller without an id. */
function SpeedDetail({ api, view, id }: Shown) {
  const { days } = view.month;
  const detail = useDetail(api, { from: days[0] ?? 0, to: (days.at(-1) ?? 0) + DAY, ...(id ? { app: id } : {}) });
  const week = view.speeds.filter((speed) => !id || speed.app === id);
  const sum = (key: 'request_count' | 'failure_count' | 'batch_count') =>
    week.reduce((total, speed) => total + (speed[key] ?? 0), 0);
  const [all, failed, batch] = [sum('request_count'), sum('failure_count'), sum('batch_count')];
  const own = id ? week[0] : undefined;
  return (
    <>
      <p className="pc-detail-lead">
        最近 7 天 {count(all)} 次，失败 {count(failed)} 次（{percent(all ? failed / all : 0)}）
        {batch > 0 && `，其中批量 ${count(batch)} 次，批量不比快慢`}
        {own?.median_ms !== undefined && `。一半的调用在 ${seconds(own.median_ms)} 内完成`}
        {own?.slow_ms !== undefined && `，95% 在 ${seconds(own.slow_ms)} 内`}。
      </p>
      <Read detail={detail}>
        {(read) => (
          <>
            <Times view={view} read={read} />
            <Failures read={read} />
          </>
        )}
      </Read>
      {id && (
        <p>
          <button type="button" className="text-button" onClick={() => openThing('app', id)}>
            看{view.nameOf('app', id)}的费用
          </button>
        </p>
      )}
    </>
  );
}

function CallsDetail({ view }: Shown) {
  const total = addUp(monthBuckets(view.buckets, view.month.now));
  const [days, callers] = useMemo(
    () => [daily(view, view.buckets, { label: '每天的调用次数', split: 'app', measure: 'calls' }), callBars(view)],
    [view],
  );
  return (
    <>
      <p className="pc-detail-lead">
        本月 {calls(total)}，失败 {count(total.failures)} 次。私有应用的调用按小时合并记录，批量按里面的条数算。
      </p>
      <h3>每天的调用次数</h3>
      <Chart drawing={days} />
      <h3>本月谁调用得多</h3>
      <Chart drawing={callers} />
    </>
  );
}

function BudgetDetail({ view }: Shown) {
  const { total, cap, forecast, daysLeft } = view.month;
  const [callers, providers] = useMemo(() => [budgetBars(view, 'callers'), budgetBars(view, 'providers')], [view]);
  return (
    <>
      <p className="pc-detail-lead">
        本月 {dollars(total.cost)}
        {cap !== undefined && `，上限 ${dollars(cap)}`}。还剩 {daysLeft} 天，照最近 7 天的速度月底约 {dollars(forecast)}
        。 竖线是每一项月底会到的位置，到上限后新的调用会被拒绝，下个 UTC 月恢复。
      </p>
      <h3>每个应用</h3>
      <Chart drawing={callers} />
      <h3>每个供应商</h3>
      <Chart drawing={providers} />
    </>
  );
}

function ModelsDetail({ view }: Shown) {
  const buckets = useMemo(() => monthBuckets(view.buckets, view.month.now), [view]);
  return (
    <>
      <p className="pc-detail-lead">接上了只说明有凭据，不代表供应商此刻一定可用。</p>
      <Shares view={view} buckets={buckets} split="model" label="本月用了哪些" />
      <h3>全部模型</h3>
      <ul className="pc-detail-rows">
        {view.models.map((model) => (
          <li key={model.id}>
            <span>{view.nameOf('model', model.id ?? '')}</span>
            <span>{providerLabel(model.provider)}</span>
            <span>
              <StateMark state={model.configured ? 'ok' : 'warn'} />
              {model.configured ? '接上了' : '没接上'}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function titleOf({ kind, id }: Opened, view: View): string {
  const titles: Record<Kind, string> = {
    app: view.nameOf('app', id),
    model: view.nameOf('model', id),
    day: `${dayName(Date.parse(`${id}T00:00:00Z`))} 的调用`,
    speed: id ? `${view.nameOf('app', id)}的快慢和失败` : '快慢和失败',
    calls: '调用次数',
    budget: '预算',
    models: '模型',
  };
  return titles[kind];
}

function Body({ opened, ...shown }: { opened: Opened } & Omit<Shown, 'id'>) {
  const props = { ...shown, id: opened.id };
  switch (opened.kind) {
    case 'app':
    case 'model':
      return <PartDetail {...props} split={opened.kind} />;
    case 'day':
      return <DayDetail {...props} />;
    case 'speed':
      return <SpeedDetail {...props} />;
    case 'calls':
      return <CallsDetail {...props} />;
    case 'budget':
      return <BudgetDetail {...props} />;
    case 'models':
      return <ModelsDetail {...props} />;
  }
}

export function UsageWindow({ opened, api, view }: { opened: Opened; api: RouterApi; view: View }) {
  return (
    <Detail title={titleOf(opened, view)} onClose={closeOpened}>
      <Body key={`${opened.kind}/${opened.id}`} opened={opened} api={api} view={view} />
    </Detail>
  );
}
