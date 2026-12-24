/**
 * 来源: the directions a run looks in, beside the page about the picked one: what it found each day and how each of its
 * sources did. The settings the runs start with are the list's last entry. The address holds the choice and the source
 * whose window is open.
 */
import { useQuery } from '@tanstack/react-query';
import { bars, columns, heat, matrix, type ColumnsOptions } from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Facts, Legend, Panel, Rail, Records, StateMark } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Direction, FeedSource, SourceCatalog } from '@ziyixi/proto/newsletter/ui/v1/source_catalog_wire';
import { recentDaysQuery, sourceCatalogQuery } from './api.ts';
import { configState, editorialLimit, editorialOrder, nodeState, short, sourceKind, time, webUrl } from './format.ts';
import { goTo, openWindow, runHref, sourcesHref, type SourcesPlace } from './route.ts';
import {
  budgetBars,
  countedOf,
  directionHeat,
  directionTitle,
  failedSources,
  newestRun,
  OTHERS,
  outcomeRows,
  pooledOf,
  revisionRows,
  SETTINGS,
  sourceColumns,
  sourceFacts,
  sourceRail,
  sourcesOf,
} from './sources.ts';
import { daysOf, stateOf, type Day } from './today.ts';
import { directionBars, directionDays, sourceGrid } from './windows.ts';

const goToDirection = (show: string): void => goTo(sourcesHref({ show }));
const openSource = (source: FeedSource): void =>
  openWindow(sourcesHref({ show: source.direction_id || OTHERS, open: source.id ?? '' }));

const legendOf = (options: ColumnsOptions) =>
  options.series.filter(({ values }) => values.some(Boolean)).map(({ name, colour = 1 }) => ({ name, colour }));

/** What a chart over the days shows until they are read, or when none of them has what it draws. */
function Waiting({ read = false, failed }: { read?: boolean; failed: boolean }) {
  if (read) return <p className="muted">最近的运行没有留下线索的去向。</p>;
  return <p className="muted">{failed ? '最近的运行暂时读不到。' : '正在读取最近的运行…'}</p>;
}

interface DaysProps {
  readonly days: readonly Day[];
  readonly read: boolean;
  readonly failed: boolean;
}

function AllDirections({ catalog, days, read, failed }: DaysProps & { catalog: SourceCatalog }) {
  const grid = useMemo(() => heat(directionHeat(catalog.directions ?? [], days, goToDirection)), [catalog, days]);
  const counted = useMemo(() => countedOf(days), [days]);
  const when = counted?.when ?? '最近一次';
  const leads = useMemo(
    () =>
      counted &&
      bars(
        directionBars(
          counted.run,
          `${counted.when}各方向的线索`,
          (row) => (row.pooled_count ?? 0) + (row.dropped_count ?? 0),
          (row) => `${row.pooled_count ?? 0} 条进候选`,
          ({ id }) => goToDirection(id),
        ),
      ),
    [counted],
  );
  const failures = useMemo(() => failedSources(catalog, openSource), [catalog]);
  return (
    <>
      <Facts items={sourceFacts(catalog, counted)} />
      <Board>
        <Panel title="每个方向每天有多少条进候选" note="颜色越深越多；点一行看这个方向">
          {read ? <Chart drawing={grid} /> : <Waiting failed={failed} />}
        </Panel>
        <Panel title={`${when}，每个方向找到多少线索`} span={failures.length > 0 ? 7 : 12}>
          {leads ? <Chart drawing={leads} /> : <Waiting read={read} failed={failed} />}
        </Panel>
        {failures.length > 0 ? (
          <Panel title="没读到的订阅源" note="点一个看它最近几次" span={5}>
            <Records label="没读到的订阅源" groups={failures} />
          </Panel>
        ) : null}
      </Board>
    </>
  );
}

function SourcePanel({ sources }: { sources: readonly FeedSource[] }) {
  const drawing = useMemo(() => {
    const open = (id: string) => {
      const source = sources.find((each) => each.id === id);
      if (source) openSource(source);
    };
    const grid = sourceGrid(sources, open);
    return grid && matrix(grid);
  }, [sources]);
  return (
    <Panel title="它读的订阅源" note="最近几次有没有读到；点一个看它自己">
      {sources.length === 0 ? <p className="muted">没有订阅源，只由模型去找。</p> : null}
      {sources.length > 0 && drawing === null ? <p className="muted">还没有读过。</p> : null}
      {drawing ? <Chart drawing={drawing} /> : null}
    </Panel>
  );
}

function OneDirection({
  direction,
  sources,
  days,
  read,
  failed,
}: DaysProps & { direction: Direction; sources: readonly FeedSource[] }) {
  const options = useMemo(() => {
    const openDay = ({ id }: { id: string }) => {
      const run = days.find(({ date }) => date === id)?.status.run;
      if (run) goTo(runHref(run));
    };
    return directionDays(days, direction.id ?? '', openDay);
  }, [days, direction.id]);
  const drawing = useMemo(() => columns(options), [options]);
  const word = direction.latest_state ? nodeState(direction.latest_state) : null;
  const pooled = pooledOf(newestRun(days), direction.id);
  return (
    <Board>
      <Panel
        title={directionTitle(direction)}
        note="每天找到的线索去了哪里；点一天看那次运行"
        aside={<Legend items={legendOf(options)} />}
      >
        <p className="direction-state">
          <StateMark state={word ? stateOf(word.tone) : 'idle'} />
          最近一次{word ? word.label : '没有运行'}
          {pooled === undefined ? '' : `，${pooled} 条候选`}
        </p>
        {read ? <Chart drawing={drawing} /> : <Waiting failed={failed} />}
        {direction.instructions ? (
          <details className="twin">
            <summary>给模型的检索说明</summary>
            <div className="instructions">{direction.instructions}</div>
          </details>
        ) : null}
      </Panel>
      <SourcePanel sources={sources} />
    </Board>
  );
}

function SourceWindow({ source, onClose }: { source: FeedSource; onClose: () => void }) {
  const drawing = useMemo(() => {
    const options = sourceColumns(source);
    return options && columns(options);
  }, [source]);
  const href = webUrl(source.url);
  const limits = [
    sourceKind(source.kind),
    source.kind === 'current_events' && '前一天（UTC）的事件，只用来核对运行',
    source.max_seeds && `每次最多取 ${source.max_seeds} 条线索`,
    source.max_age_days && `只看 ${source.max_age_days} 天内的`,
    source.enabled ? null : '现在停用，运行不读它',
  ].filter(Boolean);
  return (
    <Detail title={source.display_name || (source.id ?? '')} onClose={onClose}>
      <p className="pc-detail-lead">{limits.join('，')}。</p>
      {drawing ? (
        <>
          <h3>最近几次送来的条数</h3>
          <Chart drawing={drawing} />
        </>
      ) : null}
      {source.recent?.length ? (
        <Records label="最近几次的结果" groups={outcomeRows(source)} />
      ) : (
        <p className="muted">还没有读过。</p>
      )}
      {href ? (
        <p className="detail-links">
          <a href={href} target="_blank" rel="noopener noreferrer">
            打开订阅源
          </a>
        </p>
      ) : null}
    </Detail>
  );
}

function VersionPanel({ catalog }: { catalog: SourceCatalog }) {
  const { config } = catalog;
  const state = configState(config?.state);
  const page = webUrl(config?.revision_url);
  return (
    <Panel title="内容配置" note={state.guidance} span={5}>
      <p className="direction-state">
        <StateMark state={stateOf(state.tone)} />
        {state.label}，
        {config?.last_sync_attempt_time ? `最近检查 ${time(config.last_sync_attempt_time, true)}` : '还没有检查过'}
        {config?.sync_error_code ? `（${config.sync_error_code}）` : ''}
      </p>
      <Records label="最近用过的版本" groups={revisionRows(catalog.config_history ?? [], config?.active_revision)} />
      {page ? (
        <p className="detail-links">
          <a href={page} rel="noopener noreferrer">
            看现在的版本 {short(config?.active_revision)}
          </a>
        </p>
      ) : null}
    </Panel>
  );
}

function Settings({ catalog }: { catalog: SourceCatalog }) {
  const options = useMemo(() => budgetBars(catalog.budgets ?? []), [catalog]);
  const drawing = useMemo(() => bars(options), [options]);
  const rules = editorialOrder(Object.entries(catalog.editorial_limits ?? {}));
  return (
    <>
      <Facts items={rules.map(([key, value]) => ({ name: editorialLimit(key), value: String(value) }))} />
      <Board>
        <Panel title="每一步最慢的一次离时限多远" note="最近至多 7 次每日运行；没有单独时限的步骤不在这里" span={7}>
          {options.parts.length === 0 ? <p className="muted">还没有记录。</p> : <Chart drawing={drawing} />}
        </Panel>
        <VersionPanel catalog={catalog} />
      </Board>
      <p className="muted small page-note">每次运行开始时定下当时的配置，之后的发布不改变它。</p>
    </>
  );
}

const NO_DAYS: NonNullable<Overview['days']> = [];

/** The page beside the list, by what was picked in it; anything unknown is the page about all of them. */
function Picked({ show, catalog, ...days }: DaysProps & { show: string; catalog: SourceCatalog }) {
  if (show === SETTINGS) return <Settings catalog={catalog} />;
  const sources = sourcesOf(catalog, show);
  const direction = catalog.directions?.find(({ id }) => id === show);
  if (direction !== undefined) return <OneDirection {...{ direction, sources }} {...days} />;
  if (show === OTHERS && sources.length > 0) return <SourcePanel sources={sources} />;
  return <AllDirections catalog={catalog} {...days} />;
}

export function SourcesPage({ show = '', open, overview }: SourcesPlace & { overview: Overview }) {
  const query = useQuery(sourceCatalogQuery);
  const recent = useQuery(recentDaysQuery);
  const days = useMemo(() => daysOf(overview.days ?? NO_DAYS, recent.data?.runs ?? []), [overview.days, recent.data]);
  const catalog = query.data;
  const rail = useMemo(() => (catalog === undefined ? [] : sourceRail(catalog, countedOf(days)?.run)), [catalog, days]);
  if (catalog === undefined) {
    return (
      <p className={query.isPending ? 'muted' : 'notice'}>
        {query.isPending ? '正在读取来源…' : '来源暂时读不到，稍后刷新。'}
      </p>
    );
  }
  const current = rail.flatMap(({ items }) => items).find(({ id }) => id === show)?.id;
  const source = catalog.sources?.find(({ id }) => id === open);
  return (
    <div className="pc-railed sources">
      <Rail
        label="看哪个方向"
        {...(current === undefined ? {} : { current })}
        all={{ name: '全部', href: sourcesHref() }}
        groups={rail}
      />
      <div className="sources-main">
        <Picked show={show} catalog={catalog} days={days} read={recent.data !== undefined} failed={recent.isError} />
      </div>
      {source === undefined ? null : <SourceWindow source={source} onClose={() => openWindow(sourcesHref({ show }))} />}
    </div>
  );
}
