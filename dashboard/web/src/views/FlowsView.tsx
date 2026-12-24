import { bars, columns, count, type Colour, type Share } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { CanaryRun, FlowState, FlowsView as FlowsViewData } from '../../../worker/src/api-types.ts';
import { useAttention } from '../components/AttentionActions';
import { canaryDays } from '../components/Canary';
import { FlowMap } from '../components/FlowMap';
import { FlowWindow } from '../components/FlowWindow';
import { NoRequests } from '../components/NoRequests';
import { flowGroups } from '../lib/flows';
import { between, formatDuration, formatRelative, formatUtcDay, utcDay } from '../lib/format';
import { CANARY_OUTCOME, LEVEL } from '../lib/labels';
import { LEVEL_STATE } from '../lib/overview';
import type { Reg } from '../lib/registry';
import { routeHash } from '../router';

const open = (flow: string, stage?: string) => () =>
  window.location.assign(routeHash({ view: 'flows', flow, ...(stage === undefined ? {} : { stage }) }));

const STATE_COLOUR: Readonly<Record<string, Colour>> = {
  warn: 'warn',
  danger: 'danger',
  idle: 'quiet',
  unknown: 'quiet',
};

const HOUR_MS = 3_600_000;

/** How long ago each flow last went through, by whatever proves it. */
function Freshness({ reg, flows, now }: { reg: Reg; flows: readonly FlowState[]; now: Date }) {
  const drawing = useMemo(() => {
    const parts = flowGroups(reg)
      .flatMap((group) => group.flows)
      .flatMap((flow): Share[] => {
        const state = flows.find(({ id }) => id === flow.id);
        const at = state?.freshness.at ?? null;
        if (state === undefined || at === null) return [];
        const colour = STATE_COLOUR[LEVEL_STATE[state.level]];
        return [
          {
            name: flow.name,
            value: Math.max(0.1, (now.getTime() - Date.parse(at)) / HOUR_MS),
            text: formatRelative(at, now),
            ...(colour === undefined ? {} : { colour }),
            pick: open(flow.id),
          },
        ];
      })
      .toSorted((a, b) => b.value - a.value);
    return parts.length === 0 ? null : bars({ label: '每条流程上次走通', parts });
  }, [reg, flows, now]);
  return (
    <Panel title="上次走通是多久以前" note="由金丝雀、内容检查或请求证明；越短越新鲜" span={4}>
      {drawing === null ? <p className="empty">还没有能证明的记录。</p> : <Chart drawing={drawing} />}
    </Panel>
  );
}

const MINUTE_MS = 60_000;

/** Until the mail was handled; Home's own check that sees it comes up to half an hour later. */
const took = (run: CanaryRun | null): number | null => {
  const ms = run === null ? null : between(run.created_at, run.completed_at ?? run.finished_at);
  return ms === null ? null : ms / MINUTE_MS;
};

/** How long the synthetic mail of each day took from end to end, by how it ended. */
function Canaries({ reg, flows, now }: { reg: Reg; flows: readonly FlowState[]; now: Date }) {
  const state = flows.find(({ canary }) => canary != null);
  const flow = reg.flows.find(({ id }) => id === state?.id);
  const drawing = useMemo(() => {
    if (state?.canary == null) return null;
    const days = canaryDays(state.canary.recent, utcDay(now));
    const ended = (outcome: CanaryRun['outcome']) =>
      days.map(({ run }) => (run !== null && run.outcome === outcome ? took(run) : null));
    return columns({
      label: '金丝雀每天走完要几分钟',
      at: days.map(({ day }) => `${String(Number(day.slice(5, 7)))}/${String(Number(day.slice(8)))}`),
      title: (index) => formatUtcDay(days[index]?.day ?? ''),
      height: 150,
      every: 4,
      format: (minutes) => formatDuration(minutes * MINUTE_MS),
      series: [
        { name: CANARY_OUTCOME.ok.label, values: ended('ok'), colour: 1 },
        { name: CANARY_OUTCOME.skipped.label, values: ended('skipped'), colour: 'warn' },
        { name: CANARY_OUTCOME.failed.label, values: ended('failed'), colour: 'danger' },
      ],
      pick: open(state.id),
    });
  }, [state, now]);
  return (
    <Panel
      title="一封测试邮件走完要多久"
      note={flow === undefined ? '每天一次的金丝雀' : `每天一次的金丝雀，走「${flow.name}」`}
      span={4}
      aside={
        <Legend
          items={[
            { name: '成功', colour: 1 },
            { name: '跳过', colour: 'warn' },
            { name: '失败', colour: 'danger' },
          ]}
        />
      }
    >
      {drawing === null ? <p className="empty">没有金丝雀。</p> : <Chart drawing={drawing} />}
    </Panel>
  );
}

const BUSIEST = 5;

/** The stages with the most requests today. */
function Busiest({ reg, flows }: { reg: Reg; flows: readonly FlowState[] }) {
  const drawing = useMemo(() => {
    const parts = reg.flows
      .flatMap((flow) =>
        flow.stages.flatMap((stage): Share[] => {
          const own = flows.find(({ id }) => id === flow.id)?.stages.find(({ id }) => id === stage.id);
          const analytics = own?.analytics ?? null;
          if (analytics === null || analytics.requests === 0) return [];
          return [
            {
              name: stage.name,
              value: analytics.requests,
              text: count(analytics.requests),
              ...(analytics.errors > 0 ? { sub: `错 ${count(analytics.errors)}` } : {}),
              rows: [{ name: '流程', value: flow.name }],
              pick: open(flow.id, stage.id),
            },
          ];
        }),
      )
      .toSorted((a, b) => b.value - a.value)
      .slice(0, BUSIEST);
    return parts.length === 0 ? null : bars({ label: '今天最忙的几段', parts });
  }, [reg, flows]);
  return (
    <Panel title="今天哪几段最忙" note="UTC 的今天到现在的请求" span={4}>
      {drawing === null ? <NoRequests /> : <Chart drawing={drawing} />}
    </Panel>
  );
}

/** How many flows are well, how many stages are watched, and how the canary did. */
function factsOf(flows: readonly FlowState[], total: number) {
  const bad = flows.filter(({ level }) => level !== 'ok');
  const watched = flows.reduce((sum, { coverage }) => sum + coverage.monitored, 0);
  const stages = flows.reduce((sum, { coverage }) => sum + coverage.total, 0);
  const canary = flows.find(({ freshness }) => freshness.kind === 'canary')?.freshness;
  const worst = bad.map(({ level }) => LEVEL[level].word);
  return [
    {
      name: '流程',
      value:
        bad.length === 0
          ? `${String(total)} 条，都正常`
          : `${String(total)} 条，${String(bad.length)} 条${worst[0] ?? ''}`,
    },
    { name: '看得到的阶段', value: `${String(watched)} / ${String(stages)}` },
    ...(canary?.kind === 'canary'
      ? [{ name: '金丝雀', value: `近 ${String(canary.runs)} 次成功 ${String(canary.ok_runs)} 次` }]
      : []),
  ];
}

/**
 * 流程 `#/flows[/<flow>[/<stage>]]`: every flow on one map, three small charts, and the window of the flow or the stage
 * the address names.
 */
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
  const attention = useAttention();
  const states = flows.flows;
  // The charts' clock is the answer's: they repaint when the flows are read again, not every few seconds.
  const at = useMemo(() => new Date(flows.generated_at), [flows.generated_at]);
  const flow = registry.flows.find(({ id }) => id === focus);
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">流程</h1>
      <Facts items={factsOf(states, registry.flows.length)} />
      {registry.flows.length === 0 ? <p className="empty">还没有登记业务流程。</p> : null}
      <Board>
        <FlowMap reg={registry} flows={states} attention={attention} now={at} />
        <Freshness reg={registry} flows={states} now={at} />
        <Canaries reg={registry} flows={states} now={at} />
        <Busiest reg={registry} flows={states} />
      </Board>
      {flow === undefined ? null : (
        <FlowWindow
          reg={registry}
          flow={flow}
          state={states.find(({ id }) => id === flow.id)}
          stage={flow.stages.find(({ id }) => id === focusStage)}
          now={now}
        />
      )}
    </div>
  );
}
