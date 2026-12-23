import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { errorMessage } from '@ziyixi/owner-client';
import { useChange } from '@ziyixi/query-kit';
import { timeline, type TimelineLane } from '@ziyixi/ui-charts';
import { Board, Chart, DetailRows, Panel } from '@ziyixi/ui-charts/react';
import { Button, Card, Tag } from '@ziyixi/ui-kit';
import { Run_State, RunStep_State as Stage, type Run, type RunStep } from '@ziyixi/proto/flows/ui/v1/run_pb';
import type { Flow } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import { api, runQuery } from './api.ts';
import { at, cost, destination, elapsed, flowOf, origins, stepWords, timeText } from './model.ts';
import { Badge, Pending } from './parts.tsx';
import { Graph, Chip, Glyph } from './Graph.tsx';

const namesOf = (flow?: Flow) => new Map(flow?.steps.map((step) => [step.step, step.title]));

interface TimingProps {
  run: Run;
  flow: Flow | undefined;
  measured: number;
  open: (step: string) => void;
}
function Timing({ run, flow, measured, open }: TimingProps) {
  const chart = useMemo(() => {
    const titles = namesOf(flow);
    const start = at(run.createTime) ?? measured;
    const end = at(run.endTime) ?? measured;
    const lanes: TimelineLane[] = [];
    for (const item of run.steps) {
      const from = at(item.startTime);
      if (from === undefined) continue;
      const to = at(item.endTime) ?? end;
      const title = titles.get(item.step) || item.step;
      const span = elapsed(item.startTime, item.endTime);
      const pick = () => open(item.step);
      lanes.push({
        name: title,
        note: span,
        pick,
        runs: [
          {
            from,
            to: Math.max(from, to),
            pick,
            colour:
              item.state === Stage.FAILED
                ? 'danger'
                : item.state === Stage.SUBSTITUTED
                  ? 'warn'
                  : item.state === Stage.RUNNING
                    ? 1
                    : 'ok',
            tip: {
              title,
              rows: [
                { name: '耗时', value: span },
                { name: '调用', value: String(item.attemptCount) + ' 次' },
                { name: '费用', value: cost(item.costUsd) },
              ],
            },
          },
        ],
      });
    }
    return lanes.length
      ? timeline({
          label: '运行步骤时间线',
          from: start,
          to: Math.max(start + 1, end),
          lanes,
          laneHeight: 32,
          zoom: false,
        })
      : undefined;
  }, [flow, run, measured, open]);
  return chart ? <Chart drawing={chart} /> : <p className="muted">暂时还没有步骤记录</p>;
}

function DataBlock({ title, text }: { title: string; text: string }) {
  let content = text;
  if (text) {
    try {
      content = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* A long recorded value can end mid-field. Keep that excerpt as text. */
    }
  }
  return (
    <div>
      <h3>{title}</h3>
      {content ? <pre className="source">{content}</pre> : <p className="muted">没有记录</p>}
    </div>
  );
}

function StepDetails({ item, flow }: { item: RunStep; flow: Flow | undefined }) {
  const spec = flow?.steps.find((s) => s.step === item.step);
  return (
    <Card stack>
      <header className="heading-line">
        <h2>
          <Chip app={spec?.app ?? ''} kind={spec?.kind} />
          {spec?.title || item.step}
          <Tag tone={item.state === Stage.FAILED ? 'danger' : item.state === Stage.SUBSTITUTED ? 'warn' : 'neutral'}>
            {stepWords[item.state]}
          </Tag>
        </h2>
        <code>{spec?.method}</code>
      </header>
      <p className="hint">
        {elapsed(item.startTime, item.endTime)} · 调用了 {item.attemptCount} 次 · {cost(item.costUsd)}
      </p>
      {item.line && <p>{item.line}</p>}
      {item.failure && <p className="pc-error">{item.failure}</p>}
      <div className="pc-detail-columns">
        <DataBlock title="这次拿到的" text={item.inputJson} />
        <DataBlock title="这次给出的" text={item.outputJson} />
      </div>
    </Card>
  );
}

function Retry({ run }: { run: Run }) {
  const [problem, setProblem] = useState('');
  const retry = useChange(
    () => api.retryRun({ name: run.name }),
    () => setProblem(''),
    (error) => setProblem(errorMessage(error)),
  );
  return (
    <div className="stack">
      <Button
        size="s"
        kind="primary"
        icon={<Glyph name="history" />}
        disabled={retry.isPending}
        onClick={() => retry.mutate()}
      >
        {retry.isPending ? '正在重试…' : '从失败的步骤重试'}
      </Button>
      {problem && (
        <p className="pc-error" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

export function RunView({ id, flows }: { id: string; flows: readonly Flow[] }) {
  const result = useQuery(runQuery('flows/-/runs/' + id));
  const [selected, choose] = useState('');
  const run = result.data;
  if (!run) return <Pending error={result.error} />;
  const flow = flows.find((item) => item.name === flowOf(run.name));
  const detail = run.steps.find((item) => item.step === (selected || run.currentStep)) ?? run.steps.at(-1);
  const target = destination(run.uri);
  return (
    <>
      <h1>
        <a className="back" aria-label="返回运行记录" href="/#runs">
          ‹
        </a>
        {flow ? (
          <a className="flow-title" href={'/' + flow.name}>
            {flow.title}
          </a>
        ) : (
          '运行详情'
        )}
      </h1>
      <Card>
        <header className="heading-line">
          <div>
            <h2>
              <Badge state={run.state} />
              {run.title || '本次运行'}
            </h2>
            <p className="hint">
              {timeText(run.createTime)} · {origins[run.origin]} · {elapsed(run.createTime, run.endTime)} · 模型费用{' '}
              {cost(run.costUsd)}
            </p>
          </div>
          {run.state === Run_State.FAILED && run.retryable && <Retry run={run} />}
        </header>
        {flow && <Graph flow={flow} run={run} selected={detail?.step} onStep={choose} />}
      </Card>
      <Board>
        <Panel span={8} title="每一步用了多久">
          <Timing run={run} measured={result.dataUpdatedAt} flow={flow} open={choose} />
        </Panel>
        <Panel span={4} title={run.state === Run_State.QUIET ? '没有打扰你的原因' : '结果'}>
          <p>{run.line || (run.state === Run_State.RUNNING ? '还在运行' : '没有结果说明')}</p>
          <DetailRows
            items={[
              ['模型费用', cost(run.costUsd)],
              ...(run.nextTime ? ([['下次尝试', timeText(run.nextTime)]] as const) : []),
            ]}
          />
          {target && (
            <a className="pc-btn" data-size="s" href={target.href} rel="noreferrer">
              {target.title}
            </a>
          )}
        </Panel>
      </Board>
      {detail && <StepDetails item={detail} flow={flow} />}
      {Object.keys(run.inputs).length > 0 && (
        <Card title="启动时的输入">
          <DetailRows items={Object.entries(run.inputs)} />
        </Card>
      )}
      {result.isRefetchError && <p role="alert">{errorMessage(result.error)}</p>}
    </>
  );
}
