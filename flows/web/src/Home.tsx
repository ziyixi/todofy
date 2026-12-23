import { useQueries, useQuery } from '@tanstack/react-query';
import type { Flow } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import type { Run } from '@ziyixi/proto/flows/ui/v1/run_pb';
import { useState } from 'react';
import { Board } from '@ziyixi/ui-charts/react';
import { Card, EmptyState, Segmented, Tag } from '@ziyixi/ui-kit';
import { go } from '@ziyixi/ui-shell/react';
import { all, runsQuery, runQuery, summaryQuery } from './api.ts';
import { layers } from './layout.ts';
import { Graph } from './Graph.tsx';
import { ByDay, Costs, SlowSteps, Totals } from './Stats.tsx';
import { Pending, StartLink, Badge } from './parts.tsx';
import { runPath, timeText } from './model.ts';

function Recent({ runs }: { runs: readonly Run[] }) {
  return (
    <ul className="recent">
      {runs.map((run) => (
        <li key={run.name}>
          <a href={runPath(run.name)}>
            <strong>{run.line || run.title}</strong>
            <span>
              <Badge state={run.state} />
              {run.title} · {timeText(run.createTime)}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function Overview({ flow, recent, last }: { flow: Flow; recent: readonly Run[]; last: Run | undefined }) {
  const short = flow.steps.length <= 2;
  const beside =
    !short &&
    recent.length > 0 &&
    layers(
      flow.steps.map((step) => step.step),
      flow.edges,
    ).length <= 6;
  return (
    <Card>
      <div className={short ? 'short-flow' : ''}>
        <header className="heading-line">
          <div>
            <h2>
              <a className="flow-title" href={'/' + flow.name}>
                {flow.title}
              </a>
              {flow.paused && <Tag tone="warn">已暂停</Tag>}
              {flow.activeRunCount > 0 && <Tag tone="accent">{flow.activeRunCount} 次运行中</Tag>}
            </h2>
            <p className="hint">{flow.description}</p>
          </div>
          <StartLink flow={flow} />
        </header>
        <div className={beside ? 'side-flow' : ''}>
          <Graph flow={flow} sample={last} />
          {beside && <Recent runs={recent} />}
        </div>
      </div>
      {!beside && last && (
        <a className="last-run" href={runPath(last.name)}>
          <Badge state={last.state} />
          <span>{last.title}</span>
          <span className="when">{timeText(last.createTime)}</span>
        </a>
      )}
    </Card>
  );
}
const browse = (day: string) => go('#runs?day=' + day);

export function Home({ flows }: { flows: readonly Flow[] }) {
  const [count, setCount] = useState(30);
  const days = useQuery(summaryQuery(all));
  const recent = useQueries({ queries: flows.map((f) => runsQuery(f.name, 4)) });
  const latest = useQueries({ queries: recent.flatMap(({ data }) => (data?.[0] ? [runQuery(data[0].name)] : [])) });
  const runs = latest.flatMap((r) => (r.data ? [r.data] : []));
  const problem = [...recent, ...latest].find((item) => item.error)?.error;
  if (!flows.length) return <EmptyState title="还没有流程" />;
  return (
    <>
      <header className="heading-line">
        {days.data ? <Totals days={days.data} count={count} /> : <Pending error={days.error} />}
        <Segmented
          label="统计范围"
          size="s"
          value={count}
          onChange={setCount}
          options={[
            { value: 7, label: '7 天' },
            { value: 30, label: '30 天' },
          ]}
        />
      </header>
      {problem && <Pending error={problem} />}
      {flows.map((flow, i) => {
        const records = recent[i]?.data ?? [];
        return (
          <Overview
            key={flow.name}
            flow={flow}
            recent={records}
            last={runs.find((run) => run.name === records[0]?.name)}
          />
        );
      })}
      <Board>
        {days.data && <ByDay span={5} days={days.data} count={count} onDay={browse} />}
        <SlowSteps runs={runs} flows={flows} />
        <Costs flows={flows} />
      </Board>
    </>
  );
}
