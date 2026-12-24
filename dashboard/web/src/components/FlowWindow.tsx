/**
 * The window of one flow (`#/flows/<flow>[/<stage>]`): its stages as a strip, and under it the chosen stage in full or,
 * before one is chosen, the flow itself with its canary. A stage picked inside changes this window.
 */
import { timeline } from '@ziyixi/ui-charts';
import { Chart, Detail, Steps } from '@ziyixi/ui-charts/react';
import { useId, useMemo } from 'react';
import type { Flow, FlowState, Stage } from '../../../worker/src/api-types.ts';
import { useReleaseHistory, useSystemOverview } from '../api/queries';
import { freshLine, stageCount } from '../lib/flows';
import { utcHourWithLocal } from '../lib/format';
import { SEVERITY } from '../lib/labels';
import { signalName } from '../lib/signals';
import { lastDays, LEVEL_STATE, stateRuns, stretches } from '../lib/overview';
import { releaseRun, releasesByEntry } from '../lib/past';
import { nameOf, type Reg } from '../lib/registry';
import { routeHash } from '../router';
import { dismissedFor, useAttention } from './AttentionActions';
import { CanaryDays, CanaryFacts, CanaryHistory, CanaryToday } from './Canary';
import { StageDetail } from './StageDetail';
import { Parts, Pill } from './ui';

function CanaryBlock({ flow, state, now }: { flow: Flow; state: FlowState; now: Date }) {
  const canary = state.canary;
  const headingId = useId();
  if (!canary || !flow.canary) return null;
  return (
    <section className="canary-block" aria-labelledby={headingId}>
      <h3 id={headingId}>
        <Parts>
          {[
            '金丝雀',
            <span key="when" className="nowrap">
              每天 {utcHourWithLocal(canary.hour_utc, now)} 定时
            </span>,
          ]}
        </Parts>
      </h3>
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

/** The two weeks of the app a stage runs in: how it stood and when it was released. */
function StagePast({ reg, entry }: { reg: Reg; entry: string }) {
  const overview = useSystemOverview().data;
  const releases = useReleaseHistory().data;
  const drawing = useMemo(() => {
    const history = overview?.entries.find(({ id }) => id === entry);
    if (overview === undefined || history === undefined) return null;
    const at = new Date(overview.generated_at);
    const name = nameOf(reg, entry);
    const days = lastDays(at);
    const live = releasesByEntry(reg, releases, days).get(entry) ?? [];
    return timeline({
      label: `${name}最近 14 天`,
      from: days[0]?.from ?? 0,
      to: at.getTime(),
      lanes: [
        { name: '状态', runs: stateRuns(stretches(history, overview.starts_at)) },
        { name: '上线', runs: live.map((release) => releaseRun(name, release, at)) },
      ],
    });
  }, [reg, entry, overview, releases]);
  return drawing === null ? null : <Chart drawing={drawing} />;
}

/** The signals no stage of the flow claims. */
function Unclassified({ reg, state }: { reg: Reg; state: FlowState }) {
  if (state.unclassified.length === 0) return null;
  return (
    <section className="unclassified" aria-label="未归类的信号">
      <h3>未归类的信号</h3>
      <ul className="small">
        {state.unclassified.map((item) => (
          <li key={`${item.entry}:${item.code}`}>
            <Pill tone={SEVERITY[item.severity].tone}>{SEVERITY[item.severity].label}</Pill> {nameOf(reg, item.entry)}：
            {signalName(reg, item.entry, item.code)}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function FlowWindow({
  reg,
  flow,
  state,
  stage,
  now,
}: {
  reg: Reg;
  flow: Flow;
  state: FlowState | undefined;
  /** The stage of the address; undefined shows the flow itself. */
  stage: Stage | undefined;
  now: Date;
}) {
  const attention = useAttention();
  const own = (id: string) => state?.stages.find((each) => each.id === id);
  return (
    <Detail title={flow.name} onClose={() => window.location.assign(routeHash({ view: 'flows' }))}>
      <Steps
        label="阶段"
        items={flow.stages.map((each) => {
          const level = own(each.id)?.level ?? 'unknown';
          const dismissed = dismissedFor(attention, { flow: flow.id, stage: each.id }, level);
          return {
            name: each.name,
            text: stageCount(each, own(each.id), now),
            state: dismissed ? 'idle' : LEVEL_STATE[level],
            current: each.id === stage?.id,
            href: routeHash({ view: 'flows', flow: flow.id, stage: each.id }),
          };
        })}
      />
      {state === undefined ? <p className="small">无法获取这一项的数据，其他内容不受影响。</p> : null}
      {stage === undefined ? (
        <>
          <p>{flow.description}</p>
          {state === undefined ? null : (
            <>
              <p className="small">{freshLine(state, now)}</p>
              <Unclassified reg={reg} state={state} />
              <CanaryBlock flow={flow} state={state} now={now} />
            </>
          )}
        </>
      ) : (
        <>
          {stage.entry === null ? null : <StagePast reg={reg} entry={stage.entry} />}
          <StageDetail reg={reg} flow={flow.id} stage={stage} state={own(stage.id)} now={now} />
        </>
      )}
    </Detail>
  );
}
