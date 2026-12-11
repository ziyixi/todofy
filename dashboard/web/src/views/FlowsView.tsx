import { ChevronDown, ExternalLink } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type {
  Flow as FlowDef,
  FlowState,
  FlowsView as FlowsViewData,
  Stage as StageDef,
  StageState,
} from '../../../worker/src/api-types.ts';
import { CanaryDays, CanaryFacts, CanaryHistory, CanaryToday } from '../components/Canary';
import { SignalActions, dismissedFor, useAttention } from '../components/AttentionActions';
import { LevelMark, LevelShape } from '../components/status';
import { Metrics, Parts, Pill, RawCounts, Time } from '../components/ui';
import { flowMark, freshnessText } from '../lib/flows';
import { formatDayHour, formatDayTime, formatNumber, formatPercent, utcHourWithLocal } from '../lib/format';
import { CANARY_BADGE, LEVEL, SEVERITY, counterShort, isKnownCounter, reasonLabel, signalLabel } from '../lib/labels';
import { entryOf, nameOf, readIn, sortedByOrder, stageScripts, type Reg } from '../lib/registry';
import { httpsUrl } from '../lib/url';
import { routeHash } from '../router';

const ATTENTION = new Set(['warning', 'critical', 'unknown']);

/**
 * A stage's canary badge as its button says it: the badge's own words first (the button's name holds its visible text,
 * WCAG 2.5.3), then 金丝雀 in brackets where the badge does not say it.
 */
const canaryWords = (label: string) => (label.includes('金丝雀') ? label : `${label}（金丝雀）`);

/**
 * The one fact a stage node shows under its level word: a counter, the probe, today's requests, or
 * when its app was last read ("可达 · 14:30 检查"); never the level word again.
 */
function stageCount(stage: StageDef, state: StageState | undefined, now: Date): string {
  if (!state || state.level === 'unmonitored' || state.level === 'link') return '—';
  const counter = state.counters.find((candidate) => isKnownCounter(candidate.name));
  if (counter) return counterShort(counter.name, counter.value);
  if (state.probe) {
    if (state.probe.ok === null) return '尚未检查';
    return state.probe.http_status !== null
      ? `HTTP ${state.probe.http_status}${state.probe.latency_ms !== null ? ` · ${formatNumber(Math.round(state.probe.latency_ms))} ms` : ''}`
      : '无法访问';
  }
  if (state.analytics) return `今日 ${formatNumber(state.analytics.requests)} 次请求`;
  if (stage.entry === null || state.checked_at === null) return '—';
  const at = formatDayTime(state.checked_at, now);
  if (state.reason === 'unreachable') return `无法连接 · ${at} 检查`;
  if (state.reason === 'stale' || state.reason === 'tick_stale') return `上次 ${at}`;
  return `可达 · ${at} 检查`;
}

/** The stage a card opens on: the flow's first issue (its worst stage), else the first stage with a problem, else the first monitored one. */
function defaultStage(flow: FlowDef, state: FlowState | undefined): string | undefined {
  if (state?.first_issue) return state.first_issue.stage;
  const issue = state?.stages.find((stage) => ATTENTION.has(stage.level) || stage.level === 'held');
  const monitored = state?.stages.find((stage) => stage.level !== 'unmonitored' && stage.level !== 'link');
  return issue?.id ?? monitored?.id ?? flow.stages[0]?.id;
}

function freshLine(state: FlowState, now: Date): string {
  const fresh = state.freshness;
  if (fresh.kind === 'canary') {
    const at = fresh.at ? `${formatDayTime(fresh.at, now)}（金丝雀）` : '还没有成功记录';
    return `最后一次端到端成功：${at} · 近 ${fresh.runs} 次运行 ${fresh.ok_runs} 次成功`;
  }
  if (fresh.kind === 'none') return state.partial ? '无法判断新鲜度：部分阶段尚未接入' : '没有新鲜度数据';
  return freshnessText(fresh, now) ?? '';
}

/** Why a stage shows less than its level: no data, a stage the panel does not watch, or a reason no signal names. */
function StageNotes({
  stage,
  entry,
  state,
  unseen,
}: {
  stage: StageDef;
  entry: ReturnType<typeof entryOf>;
  state: StageState | undefined;
  unseen: boolean;
}) {
  return (
    <>
      {!state ? <p className="small">无法获取这一阶段的数据，其他内容不受影响。</p> : null}
      {unseen ? (
        <p className="small">{stage.note ?? (entry ? `${entry.name} 未接入监控` : '这一阶段在面板之外')}</p>
      ) : null}
      {state &&
      state.reason &&
      state.level !== 'ok' &&
      !unseen &&
      !state.signals.some((signal) => signal.code === state.reason) ? (
        <p className="small">原因：{reasonLabel(state.reason)}</p>
      ) : null}
    </>
  );
}

/**
 * A stage's facts beside its signals: its counters (the named ones in a line, the others raw), today's requests, the
 * probe and the canary.
 */
function StageFacts({ state, now }: { state: StageState | undefined; now: Date }) {
  const named = (state?.counters ?? []).filter((counter) => isKnownCounter(counter.name));
  return (
    <>
      {named.length > 0 ? (
        <p className="small detail-line">
          <span className="muted">计数 </span>
          {named.map((counter) => counterShort(counter.name, counter.value)).join(' · ')}
        </p>
      ) : null}
      <RawCounts
        entries={(state?.counters ?? [])
          .filter((counter) => !isKnownCounter(counter.name))
          .map((counter) => [counter.name, counter.value] as const)}
      />
      {state?.analytics ? (
        <p className="small detail-line">
          <span className="muted">今日请求 </span>
          {formatNumber(state.analytics.requests)} · 错误 {formatNumber(state.analytics.errors)}
          {state.analytics.error_percent === null
            ? state.analytics.requests > 0
              ? '（样本太少，不判定）'
              : ''
            : `（${formatPercent(state.analytics.error_percent)}）`}
          {state.analytics.last_active_hour ? (
            <>
              {' '}
              · 最近有请求 <span className="nowrap">{formatDayHour(state.analytics.last_active_hour, now)}</span>
            </>
          ) : (
            ''
          )}
        </p>
      ) : null}
      {state?.probe ? (
        <p className="small detail-line">
          <span className="muted">探测 </span>
          {state.probe.checked_at === null ? (
            '尚未检查'
          ) : (
            <>
              {state.probe.http_status !== null ? `HTTP ${state.probe.http_status}` : '无法访问'}
              {state.probe.latency_ms !== null ? ` · ${formatNumber(Math.round(state.probe.latency_ms))} ms` : ''}
              {' · '}
              <span className="nowrap">{formatDayTime(state.probe.checked_at, now)} 检查</span>
            </>
          )}
        </p>
      ) : null}
      {state?.canary ? (
        <p className="small detail-line">
          <span className="muted">金丝雀 </span>
          {CANARY_BADGE[state.canary].label}
        </p>
      ) : null}
    </>
  );
}

function StageDetail({
  reg,
  flow,
  stage,
  state,
  now,
}: {
  reg: Reg;
  flow: string;
  stage: StageDef;
  state: StageState | undefined;
  now: Date;
}) {
  const headingId = useId();
  const entry = entryOf(reg, stage.entry);
  const scripts = stageScripts(reg, stage);
  // An entry without pages of its own links the console it is read in (the Newsletter engine's runs and issues).
  const reader = readIn(reg, entry);
  const url = httpsUrl(entry?.url) ?? reader?.url ?? null;
  const urlName = reader?.name ?? entry?.name;
  const level = state?.level ?? 'unknown';
  const attention = useAttention();
  const dismissed = dismissedFor(attention, { flow, stage: stage.id }, level);
  const unseen = level === 'unmonitored' || level === 'link';
  return (
    <section className="stage-detail" aria-labelledby={headingId}>
      <h4 id={headingId} className="stage-detail-title">
        {stage.name}
        <span aria-hidden="true" className="muted">
          {' '}
          ·{' '}
        </span>
        {dismissed ? <Pill tone="neutral">本批提醒已关闭</Pill> : <LevelMark level={level} />}
      </h4>
      <StageNotes stage={stage} entry={entry} state={state} unseen={unseen} />
      {state && state.signals.length > 0 ? (
        <ul className="signal-list" aria-label="信号">
          {state.signals.map((signal) => {
            const label = signalLabel(signal.code);
            return (
              <li key={signal.code} className="signal">
                <div className="signal-head">
                  <Pill tone={SEVERITY[signal.severity].tone}>{SEVERITY[signal.severity].label}</Pill>
                  <span className="signal-label">{label}</span>
                </div>
                {signal.since ? (
                  <p className="small muted">
                    开始于 <Time iso={signal.since} now={now} />
                  </p>
                ) : null}
                <Metrics metrics={signal.metrics} />
                {stage.entry ? (
                  <SignalActions
                    source={stage.entry}
                    code={signal.code}
                    target={{ flow, stage: stage.id, entry: stage.entry }}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <StageFacts state={state} now={now} />
      {scripts.length > 0 || url ? (
        <p className="detail-links">
          {scripts.length > 0 ? (
            <a href={routeHash({ view: 'usage', script: scripts[0] as string })}>
              在「用量」中查看 {scripts.join('、')} →
            </a>
          ) : null}
          {url && urlName ? (
            <a href={url} target="_blank" rel="noreferrer noopener" aria-label={`打开 ${urlName}（新标签页）`}>
              打开 {urlName}
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}

function CanaryBlock({ flow, state, now }: { flow: FlowDef; state: FlowState; now: Date }) {
  const canary = state.canary;
  const headingId = useId();
  if (!canary || !flow.canary) return null;
  return (
    <section className="canary-block" aria-labelledby={headingId}>
      <h4 id={headingId}>
        <Parts>
          {[
            '金丝雀',
            <span key="when" className="nowrap">
              每天 {utcHourWithLocal(canary.hour_utc, now)} 定时
            </span>,
          ]}
        </Parts>
      </h4>
      <CanaryDays canary={canary} now={now} />
      <CanaryToday canary={canary} now={now} />
      <p className="small muted">覆盖范围：{flow.canary.scope_note}</p>
      <CanaryFacts canary={canary} now={now} />
      <p className="small">
        手动运行在<a href={routeHash({ view: 'apps', app: 'home' })}>「个人控制台」的应用页</a>
      </p>
      <CanaryHistory canary={canary} now={now} />
    </section>
  );
}

/**
 * A flow card's body. Open: the description and freshness, the chain of stages to select one from, the selected stage's
 * detail and the canary, and the signals no stage claims. Closed: its stages as a chain of pills, and its freshness.
 */
function FlowBody({
  reg,
  flow,
  state,
  open,
  selected,
  onSelect,
  now,
}: {
  reg: Reg;
  flow: FlowDef;
  state: FlowState | undefined;
  open: boolean;
  selected: string | undefined;
  onSelect: (id: string) => void;
  now: Date;
}) {
  const attention = useAttention();
  const stageState = (id: string) => state?.stages.find((stage) => stage.id === id);
  const current = flow.stages.find((stage) => stage.id === selected);
  if (!open) {
    return (
      <>
        <ol className="pill-chain" aria-label="阶段">
          {flow.stages.map((stage, index) => {
            const stageLevel = stageState(stage.id)?.level ?? 'unknown';
            const stageDismissed = dismissedFor(attention, { flow: flow.id, stage: stage.id }, stageLevel);
            return (
              <li key={stage.id}>
                {index > 0 ? (
                  <span className="stage-arrow" aria-hidden="true">
                    →
                  </span>
                ) : null}
                <span className={`stage-pill stage-${stageLevel}${stageDismissed ? ' stage-dismissed' : ''}`}>
                  {stageDismissed ? null : <LevelShape level={stageLevel} size={10} />}
                  {stage.name}
                  <span className="visually-hidden">
                    ：{stageDismissed ? '本批提醒已关闭' : LEVEL[stageLevel].word}
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
        {state ? <p className="small flow-fresh">{freshLine(state, now)}</p> : null}
      </>
    );
  }
  return (
    <>
      <p className="small muted">{flow.description}</p>
      {state ? <p className="small flow-fresh">{freshLine(state, now)}</p> : null}
      <ol className="stage-chain" aria-label="阶段">
        {flow.stages.map((stage, index) => {
          const item = stageState(stage.id);
          const stageLevel = item?.level ?? 'unknown';
          const stageDismissed = dismissedFor(attention, { flow: flow.id, stage: stage.id }, stageLevel);
          const count = stageCount(stage, item, now);
          const badge = item?.canary ? CANARY_BADGE[item.canary] : null;
          return (
            <li key={stage.id} className="stage">
              {index > 0 ? (
                <span className="stage-arrow" aria-hidden="true">
                  →
                </span>
              ) : null}
              <button
                type="button"
                className={`stage-node stage-${stageLevel}${stageDismissed ? ' stage-dismissed' : ''}`}
                aria-pressed={selected === stage.id}
                aria-label={`阶段 ${index + 1} ${stage.name}：${stageDismissed ? '提醒已关闭' : LEVEL[stageLevel].word}，${count}${badge ? `，${canaryWords(badge.label)}` : ''}`}
                onClick={() => onSelect(stage.id)}
              >
                <span className="stage-name">
                  {stageDismissed ? null : <LevelShape level={stageLevel} />}
                  {stage.name}
                </span>
                <span className={`level-word level-${stageDismissed ? 'neutral' : LEVEL[stageLevel].tone}`}>
                  {stageDismissed ? '提醒已关闭' : LEVEL[stageLevel].word}
                </span>
                <span className="stage-count">{count}</span>
                {badge ? <span className={`canary-badge canary-${item?.canary}`}>{badge.label}</span> : null}
              </button>
            </li>
          );
        })}
      </ol>
      <div className="flow-detail">
        {current ? (
          <StageDetail reg={reg} flow={flow.id} stage={current} state={stageState(current.id)} now={now} />
        ) : null}
        {state ? <CanaryBlock flow={flow} state={state} now={now} /> : null}
      </div>
      {state && state.unclassified.length > 0 ? (
        <section className="unclassified" aria-label="未归类的信号">
          <h4>未归类的信号</h4>
          <ul className="small">
            {state.unclassified.map((item) => (
              <li key={`${item.entry}:${item.code}`}>
                <Pill tone={SEVERITY[item.severity].tone}>{SEVERITY[item.severity].label}</Pill>{' '}
                {nameOf(reg, item.entry)}：{signalLabel(item.code)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function FlowCard({
  reg,
  flow,
  state,
  focused,
  focusStage,
  now,
}: {
  reg: Reg;
  flow: FlowDef;
  state: FlowState | undefined;
  focused: boolean;
  /** The stage of the route (#/flows/<flow>/<stage>): selected and scrolled to, also when the card is open. */
  focusStage: string | undefined;
  now: Date;
}) {
  const mark = state ? flowMark(state) : { level: 'unknown' as const, word: LEVEL.unknown.word };
  const level = mark.level;
  const attention = useAttention();
  const dismissed = dismissedFor(attention, { flow: flow.id }, level);
  const [open, setOpen] = useState(() => focused || ATTENTION.has(level));
  const routeStage =
    focused && focusStage !== undefined && flow.stages.some((stage) => stage.id === focusStage)
      ? focusStage
      : undefined;
  const [selected, setSelected] = useState(() => routeStage ?? defaultStage(flow, state));
  const card = useRef<HTMLElement>(null);
  const bodyId = useId();
  const titleId = useId();

  // When the route comes to focus this flow (or one of its stages), the card opens on that stage: state adjusted while
  // rendering, as React advises for a prop change, and the scroll after the commit.
  const [route, setRoute] = useState({ focused, routeStage });
  if (route.focused !== focused || route.routeStage !== routeStage) {
    setRoute({ focused, routeStage });
    if (focused) {
      setOpen(true);
      if (routeStage !== undefined) setSelected(routeStage);
    }
  }
  useEffect(() => {
    if (focused) card.current?.scrollIntoView?.({ block: 'start' });
  }, [focused, routeStage]);

  const word = mark.word;
  const coverage =
    state && state.coverage.monitored < state.coverage.total
      ? `已监测 ${state.coverage.monitored}/${state.coverage.total}`
      : null;

  return (
    <article
      ref={card}
      id={`flow-${flow.id}`}
      className={`flow-card${open ? ' flow-card-open' : ''}`}
      aria-labelledby={titleId}
    >
      {/* The toggle keeps the head's top right at every width; the name, its mark and coverage wrap beside it. */}
      <div className="flow-head">
        <div className="flow-title">
          <h3 id={titleId}>{flow.name}</h3>
          {dismissed ? (
            <Pill tone="neutral">本批提醒已关闭</Pill>
          ) : (
            <LevelMark level={level} word={word} className="level-badge" />
          )}
          {coverage ? <span className="small muted nowrap flow-coverage">{coverage}</span> : null}
        </div>
        <button
          type="button"
          className="btn btn-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={`${open ? '收起' : '展开'} ${flow.name}`}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? '收起' : '展开'}
          <ChevronDown size={15} aria-hidden="true" className={open ? 'flip' : undefined} />
        </button>
      </div>
      {!state ? <p className="small">无法获取这一项的数据，其他内容不受影响。</p> : null}

      <div id={bodyId} className={open ? 'flow-body' : 'flow-body flow-body-compact'}>
        <FlowBody
          reg={reg}
          flow={flow}
          state={state}
          open={open}
          selected={selected}
          onSelect={setSelected}
          now={now}
        />
      </div>
    </article>
  );
}

/** 流程 `#/flows[/<flow>]` (formerly 业务流程): cards by business group; each flow a chain of stages. */
export function FlowsView({
  registry,
  flows,
  focus,
  focusStage,
  now,
}: {
  registry: Reg;
  flows: FlowsViewData;
  focus?: string;
  focusStage?: string;
  now: Date;
}) {
  const groups = sortedByOrder(registry.flow_groups)
    .map((group) => ({ group, items: sortedByOrder(registry.flows.filter((flow) => flow.group === group.id)) }))
    .filter(({ items }) => items.length > 0);
  return (
    <div className="view view-flows">
      <div className="view-head">
        <h1>流程</h1>
        <p className="small muted">
          按业务分组。每个流程由有序阶段组成，一个流程可以跨多个 Worker；流程状态取已接入阶段中最差的一个。
        </p>
      </div>
      {groups.length === 0 ? <p className="empty">还没有登记业务流程。</p> : null}
      {groups.map(({ group, items }) => (
        <section key={group.id} className="flow-group" aria-labelledby={`flow-group-${group.id}`}>
          <h2 id={`flow-group-${group.id}`} className="group-title">
            {group.name}
          </h2>
          <div className="flow-cards">
            {items.map((flow) => (
              <FlowCard
                key={flow.id}
                reg={registry}
                flow={flow}
                state={flows.flows.find((item) => item.id === flow.id)}
                focused={focus === flow.id}
                focusStage={focus === flow.id ? focusStage : undefined}
                now={now}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
