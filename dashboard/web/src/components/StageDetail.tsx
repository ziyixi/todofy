/** One stage of a flow in full, in the window 流程 opens: why it stands as it does, its signals and its facts. */
import { ExternalLink } from 'lucide-react';
import { useId } from 'react';
import type { Stage as StageDef, StageState } from '../../../worker/src/api-types.ts';
import { formatDayHour, formatDayTime, formatNumber, formatPercent } from '../lib/format';
import { CANARY_BADGE, counterShort, isKnownCounter } from '../lib/labels';
import { entryOf, readIn, stageScripts, type Reg } from '../lib/registry';
import { signalName } from '../lib/signals';
import { httpsUrl } from '../lib/url';
import { routeHash } from '../router';
import { SignalActions, dismissedFor, useAttention } from './AttentionActions';
import { LossPill } from './LossPill';
import { LevelMark } from './status';
import { Metrics, Pill, RawCounts, Time } from './ui';

/** Why a stage shows less than its level: no data, a stage the panel does not watch, or a reason no signal names. */
function StageNotes({
  reg,
  stage,
  entry,
  state,
  unseen,
}: {
  reg: Reg;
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
        <p className="small">原因：{signalName(reg, stage.entry ?? '', state.reason)}</p>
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

export function StageDetail({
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
      <h3 id={headingId} className="stage-detail-title">
        {stage.name}
        <span aria-hidden="true" className="muted">
          {' '}
          ·{' '}
        </span>
        {dismissed ? <Pill tone="neutral">本批提醒已关闭</Pill> : <LevelMark level={level} />}
      </h3>
      <StageNotes reg={reg} stage={stage} entry={entry} state={state} unseen={unseen} />
      {state && state.signals.length > 0 ? (
        <ul className="signal-list" aria-label="信号">
          {state.signals.map((signal) => {
            const label = signalName(reg, stage.entry ?? '', signal.code);
            return (
              <li key={signal.code} className="signal">
                <div className="signal-head">
                  <LossPill reg={reg} source={stage.entry ?? ''} code={signal.code} />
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
                    reg={reg}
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
