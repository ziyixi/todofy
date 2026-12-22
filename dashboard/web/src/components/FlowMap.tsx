/**
 * 流程's first screen (docs/design.md "Home's pages"): every flow as one line of its stages, so where a flow stands and
 * where it is stuck is seen without opening anything. A flow's name opens it, a stage opens that stage.
 */
import { systemMap, type MapRoute, type MapStop, type State } from '@ziyixi/ui-charts';
import { Chart, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { Attention, Flow, FlowState, StageState } from '../../../worker/src/api-types.ts';
import { flowGroups, flowMark, freshnessText, stageCount } from '../lib/flows';
import { formatNumber } from '../lib/format';
import { CANARY_BADGE, LEVEL } from '../lib/labels';
import { LEVEL_STATE } from '../lib/overview';
import type { Reg } from '../lib/registry';
import { routeHash } from '../router';
import { dismissedFor } from './AttentionActions';

const STOP_WIDTH = 126;

const show = (flow: string, stage?: string) => () =>
  window.location.assign(routeHash({ view: 'flows', flow, ...(stage === undefined ? {} : { stage }) }));

/** Whether something went through a stage today: counted by Cloudflare, or proved by the canary. */
const moving = (state: StageState | undefined): boolean =>
  state !== undefined &&
  state.level !== 'held' &&
  ((state.analytics?.requests ?? 0) > 0 ||
    state.canary === 'verified' ||
    state.counters.some(({ name, value }) => /(24h|today)/.test(name) && value > 0));

interface Row {
  readonly flow: Flow;
  readonly state: FlowState | undefined;
  readonly row: number;
}

function stopsOf({ flow, state, row }: Row, attention: Attention | undefined, now: Date): MapStop[] {
  const fresh = state === undefined ? null : freshnessText(state.freshness, now);
  const mark = state === undefined ? LEVEL.unknown.word : flowMark(state).word;
  return [
    {
      id: flow.id,
      name: flow.name,
      text: mark,
      column: 0,
      row,
      ...(fresh === null ? {} : { rows: [{ name: '新鲜度', value: fresh }] }),
      pick: show(flow.id),
    },
    ...flow.stages.map((stage, index): MapStop => {
      const own = state?.stages.find(({ id }) => id === stage.id);
      const level = own?.level ?? 'unknown';
      const dismissed = dismissedFor(attention, { flow: flow.id, stage: stage.id }, level);
      const quiet: State = dismissed ? 'idle' : LEVEL_STATE[level];
      return {
        id: `${flow.id}/${stage.id}`,
        name: stage.name,
        text: stageCount(stage, own, now),
        column: index + 1,
        row,
        state: quiet,
        word: dismissed ? '提醒已关闭' : LEVEL[level].word,
        ...(own?.canary == null ? {} : { rows: [{ name: '金丝雀', value: CANARY_BADGE[own.canary].label }] }),
        pick: show(flow.id, stage.id),
      };
    }),
  ];
}

function routesOf({ flow, state }: Row): MapRoute[] {
  return flow.stages.map((stage, index) => {
    const before = flow.stages[index - 1];
    const own = state?.stages.find(({ id }) => id === stage.id);
    const requests = own?.analytics?.requests ?? 0;
    return {
      from: before === undefined ? flow.id : `${flow.id}/${before.id}`,
      to: `${flow.id}/${stage.id}`,
      width: 2.5,
      text: requests > 0 ? `今天 ${formatNumber(requests)} 次请求` : null,
      busy: moving(own) ? 0.35 : 0,
    };
  });
}

/** Every flow with its row on the map, group by group. */
const rowsOf = (reg: Reg, states: readonly FlowState[]): Row[] =>
  flowGroups(reg)
    .flatMap(({ flows }) => flows)
    .map((flow, row) => ({ flow, state: states.find(({ id }) => id === flow.id), row }));

export function FlowMap({
  reg,
  flows,
  attention,
  now,
}: {
  reg: Reg;
  flows: readonly FlowState[];
  attention: Attention | undefined;
  now: Date;
}) {
  const drawing = useMemo(() => {
    const rows = rowsOf(reg, flows);
    return systemMap({
      label: '每条流程从头到尾的每一段现在怎么样',
      stopWidth: STOP_WIDTH,
      stops: rows.flatMap((row) => stopsOf(row, attention, now)),
      routes: rows.flatMap(routesOf),
    });
  }, [reg, flows, attention, now]);
  return (
    <Panel
      title="每条流程走到哪一段"
      note="从左到右是一条流程的每一段；有东西经过的线上有点在走，断了的变红。点一段看它的信号和数字"
      aside={
        <Legend
          items={[
            { name: '正常', colour: 'ok' },
            { name: '小问题', colour: 'warn' },
            { name: '断了', colour: 'danger' },
            { name: '看不到', colour: 'quiet' },
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}
