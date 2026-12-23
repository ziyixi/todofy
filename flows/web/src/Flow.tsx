import { useQuery } from '@tanstack/react-query';
import { Board, DetailRows, Panel, Rail, type RailGroup } from '@ziyixi/ui-charts/react';
import { Card, EmptyState, Segmented, Tag } from '@ziyixi/ui-kit';
import type { Flow, FlowStep } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { go } from '@ziyixi/ui-shell/react';
import { Chip, Graph, StepInfo } from './Graph.tsx';
import { runsQuery, summaryQuery } from './api.ts';
import { ByDay, Costs } from './Stats.tsx';
import { StartLink, RunRows, Pending } from './parts.tsx';
import { nodeMethod, timeText } from './model.ts';

export function FlowView({ flow, hash }: { flow: Flow; hash: string }) {
  const recent = useQuery(runsQuery(flow.name, 6));
  const days = useQuery(summaryQuery(flow.name));
  const start = flow.start;
  const source = hash === '#source';
  return (
    <>
      <header className="heading-line">
        <h1>
          <a href="/" aria-label="返回流程" className="back">
            ‹
          </a>
          <Chip app={start?.app ?? ''} />
          {flow.title}
        </h1>
        <div className="inline">
          <StartLink flow={flow} />
          {flow.paused && <Tag tone="warn">已暂停</Tag>}
          <Segmented
            label="流程详情"
            value={source ? 'source' : 'overview'}
            size="s"
            options={[
              { value: 'overview', label: '最近 30 天' },
              { value: 'source', label: '流程文件' },
            ]}
            onChange={(key) => go(key === 'source' ? '#source' : '')}
          />
        </div>
      </header>
      <Card>
        <p className="hint">{flow.description}</p>
        <Graph flow={flow} />
      </Card>
      {source ? (
        <Card title="流程文件" meta={<Tag>只读</Tag>}>
          <pre className="source">{flow.definition}</pre>
        </Card>
      ) : (
        <>
          <Board>
            {days.data ? <ByDay span={5} days={days.data} count={30} /> : <Pending error={days.error} />}
            <Panel span={4} title="怎么开始">
              <DetailRows
                items={[
                  ['来源', start?.title || '手动开始'],
                  ...(start?.method
                    ? ([
                        ['检查接口', start.method],
                        ['检查间隔', String(start.intervalMinutes) + ' 分钟'],
                      ] as const)
                    : []),
                  ...(start?.lastAnswerTime ? ([['最近检查', timeText(start.lastAnswerTime)]] as const) : []),
                  ['正在运行', String(flow.activeRunCount) + ' 次'],
                  ['每天上限', String(flow.limits?.runsPerDay ?? 0) + ' 次'],
                ]}
              />
              {start?.failure && <p className="pc-error">上次检查失败 · {start.failure}</p>}
            </Panel>
            <Costs flows={[flow]} />
          </Board>
          <Card title="最近几次">
            {recent.data ? <RunRows runs={recent.data} /> : <Pending error={recent.error} />}
          </Card>
        </>
      )}
    </>
  );
}

interface Entry {
  flow: Flow;
  step?: FlowStep;
}
const owners: Record<string, string> = { books: '书架', tasks: '任务', watch: '网页监视' };

function directory(flows: readonly Flow[]) {
  const methods = new Map<string, Entry[]>();
  const add = (name: string, item: Entry) => {
    const known = methods.get(name) ?? [];
    known.push(item);
    methods.set(name, known);
  };
  for (const flow of flows) {
    if (flow.start?.method) add(flow.start.method, { flow });
    for (const step of flow.steps) add(nodeMethod(step), { flow, step });
  }
  const menu = new Map<string, RailGroup['items'][number][]>();
  for (const [name, entries] of methods) {
    const first = entries[0];
    if (!first) continue;
    const source = first.flow.start;
    const group = owners[first.step?.app ?? source?.app ?? ''] ?? '流程';
    const items = menu.get(group) ?? [];
    const title = first.step ? (first.step.method ? first.step.title : name) : source?.title;
    items.push({ id: name, name: title || name, href: '#nodes?step=' + encodeURIComponent(name) });
    menu.set(group, items);
  }
  return { methods, groups: Array.from(menu, ([name, items]) => ({ name, items })) };
}

function EffectTag({ step }: { step?: FlowStep | undefined }) {
  if (!step || step.effect === Effect.READ) return <Tag>只读</Tag>;
  if (step.effect === Effect.CHANGE) return <Tag tone="accent">写入</Tag>;
  if (step.effect === Effect.SPEND) return <Tag tone="warn">会产生费用</Tag>;
  return null;
}

function NodeUse({ flow, step }: Entry) {
  const branch = flow.edges.filter((edge) => edge.sourceStep === (step?.step ?? ''));
  const title = step?.title || flow.start?.title;
  return (
    <Card title={<a href={'/' + flow.name}>{flow.title}</a>} meta={<EffectTag step={step} />} stack>
      <h3>{title}</h3>
      {step ? (
        <StepInfo step={step} />
      ) : (
        <p className="node-name">
          <Chip app={flow.start?.app ?? ''} />每 {flow.start?.intervalMinutes} 分钟检查一次{' '}
          <code>{flow.start?.method}</code>
        </p>
      )}
      {branch.length > 0 && (
        <div className="node-next">
          <h3>接下来</h3>
          <ul>
            {branch.map((edge) => (
              <li key={edge.targetStep}>
                {edge.label && <Tag>{edge.label}</Tag>}
                {flow.steps.find((s) => s.step === edge.targetStep)?.title || edge.targetStep}
              </li>
            ))}
          </ul>
        </div>
      )}
      <a href={'/' + flow.name + '#source'}>查看流程文件</a>
    </Card>
  );
}

export function Nodes({ flows, hash }: { flows: readonly Flow[]; hash: string }) {
  const { methods, groups } = directory(flows);
  const selected = new URLSearchParams(hash.split('?')[1]).get('step') ?? groups[0]?.items[0]?.id ?? '';
  const entries = methods.get(selected);
  if (!entries?.length) return <EmptyState title="还没有用到节点" />;
  return (
    <>
      <h1 className="pc-visually-hidden">节点</h1>
      <p className="hint">当前流程用到的节点，以及各流程传给它们的内容。</p>
      <div className="pc-railed">
        <Rail label="节点" groups={groups} current={selected} />
        <div className="stack">
          {entries.map((entry) => (
            <NodeUse key={entry.flow.name + '/' + (entry.step?.step ?? '')} {...entry} />
          ))}
        </div>
      </div>
    </>
  );
}
