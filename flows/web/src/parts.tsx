import { useQuery } from '@tanstack/react-query';
import { startersQuery } from './api.ts';
import { errorMessage } from '@ziyixi/owner-client';
import { Run_State as State, type Run } from '@ziyixi/proto/flows/ui/v1/run_pb';
import type { Flow } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import { EmptyState, Loading } from '@ziyixi/ui-kit';
import { StateMark } from '@ziyixi/ui-charts/react';
import { Glyph } from './Graph.tsx';
import { elapsed, flowOf, runPath, stateWords, timeText } from './model.ts';

export function Pending({ error }: { error: Error | null }) {
  return error ? <EmptyState title="暂时读不到" hint={errorMessage(error)} /> : <Loading text="正在读取" />;
}
export function StartLink({ flow }: { flow: Flow }) {
  const { data } = useQuery({ ...startersQuery, enabled: !flow.paused && !flow.start?.method });
  const starter = data?.find((item) => item.flow === flow.name);
  if (flow.paused || !starter) return null;
  return (
    <a className="pc-btn" data-size="s" data-kind="tint" href={'/new?flow=' + encodeURIComponent(flow.name.slice(6))}>
      <Glyph name="link" />
      {starter.inputs.some((input) => input.kind === 'link') ? '丢个链接试试' : '开始'}
    </a>
  );
}

export function Badge({ state }: { state: State }) {
  const colour =
    state === State.DONE ? 'ok' : state === State.FAILED ? 'danger' : state === State.QUIET ? 'idle' : 'warn';
  return (
    <span className="result-badge">
      <StateMark state={colour} />
      {stateWords[state] ?? '未知'}
    </span>
  );
}

export function RunRows({ runs, flows }: { runs: readonly Run[]; flows?: readonly Flow[] }) {
  if (!runs.length) return <p className="muted">还没有运行记录</p>;
  return (
    <ul className="run-list">
      {runs.map((run) => {
        const flow = flows?.find((item) => item.name === flowOf(run.name));
        return (
          <li key={run.name}>
            <a className="run-row" href={runPath(run.name)}>
              <span className="when">{timeText(run.createTime)}</span>
              <Badge state={run.state} />
              <span className="subject">
                {flow && <small>{flow.title}</small>}
                {run.title || flow?.title || '本次运行'}
              </span>
              <span className="outcome">{run.line}</span>
              <span className="took">{elapsed(run.createTime, run.endTime)}</span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}
