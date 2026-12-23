import { FlowStep_Kind as Kind, type Flow, type FlowStep } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import { RunStep_State as State, type Run } from '@ziyixi/proto/flows/ui/v1/run_pb';
import { Button, Dialog } from '@ziyixi/ui-kit';
import { DetailRows } from '@ziyixi/ui-charts/react';
import { icon, type IconName } from '@ziyixi/ui-shell';
import { useLayoutEffect, useRef, useState } from 'react';
import { arrange, connection } from './layout.ts';
import { elapsed, kindWords, nodeMethod, origins, stepWords } from './model.ts';

export function Glyph({ name }: { name: IconName }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    ref.current?.replaceChildren(icon(name));
  }, [name]);
  return <span aria-hidden="true" className="glyph" ref={ref} />;
}

function StepMark({ state }: { state: State }) {
  const mark = state === State.FAILED ? '×' : state === State.RUNNING ? '…' : state === State.SUBSTITUTED ? '↪' : '✓';
  return (
    <>
      <span className="state-symbol" aria-hidden="true">
        {mark}
      </span>
      <span className="pc-visually-hidden">{stepWords[state]}</span>
    </>
  );
}

function face(app: string, kind?: Kind): [IconName, string] {
  if (kind === Kind.ASK) return ['bot', 'violet'];
  if (kind === Kind.WAIT) return ['history', 'amber'];
  if (kind === Kind.RECORD) return ['database', 'slate'];
  if (kind === Kind.SWITCH) return ['workflow', 'blue'];
  if (app === 'books') return ['notebook-pen', 'amber'];
  if (app === 'tasks') return ['list-checks', 'green'];
  if (app === 'watch') return ['eye', 'blue'];
  return ['link', 'teal'];
}
export function Chip({ app = '', kind }: { app?: string; kind?: Kind }) {
  const [name, hue] = face(app, kind);
  return (
    <span className={'pc-chip pc-hue-' + hue}>
      <Glyph name={name} />
    </span>
  );
}

export function StepInfo({ step }: { step: FlowStep }) {
  return (
    <>
      <p className="node-name">
        <Chip app={step.app} kind={step.kind} />
        {kindWords[step.kind]} <code>{nodeMethod(step)}</code>
      </p>
      {step.fields.length > 0 && <DetailRows items={step.fields.map(({ field, value }) => [field, value])} />}
    </>
  );
}

interface GraphProps {
  flow: Flow;
  run?: Run;
  sample?: Run | undefined;
  selected?: string;
  onStep?: (id: string) => void;
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(900);
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host || !window.ResizeObserver) return;
    const measure = () => {
      if (host.clientWidth > 0) setWidth(host.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

function trigger(flow: Flow, run?: Run) {
  const source = flow.start;
  if (run) return origins[run.origin] ?? '触发';
  if (source?.method) return source.intervalMinutes ? '每 ' + String(source.intervalMinutes) + ' 分钟' : source.method;
  return '手动开始';
}

/** The SVG connects the same focusable cards on both layouts. It never decides which path actually ran. */
export function Graph({ flow, run, sample, selected, onStep }: GraphProps) {
  const { ref, width } = useWidth();
  const [detail, setDetail] = useState<FlowStep>();
  const layout = arrange(
    flow.steps.map((step) => step.step),
    flow.edges,
    width,
  );
  const boxes = new Map(layout.nodes.map((node) => [node.id, node]));
  const steps = new Map(flow.steps.map((step) => [step.step, step]));
  const history = run ?? sample;
  const visits = new Map(history?.steps.map((step) => [step.step, step]));
  const active = (id: string) => !history || !id || visits.has(id);
  const stage = (id: string) => visits.get(id)?.state;
  return (
    <>
      <div
        className="diagram"
        ref={ref}
        role="group"
        aria-label={flow.title + '流程图'}
        data-vertical={layout.vertical}
        style={{ height: layout.height }}
      >
        <svg className="connectors" width={width} height={layout.height} aria-hidden="true">
          {flow.edges.map(({ sourceStep, targetStep }) => {
            const a = boxes.get(sourceStep),
              b = boxes.get(targetStep);
            if (!a || !b) return null;
            const edge = connection(a, b, layout.vertical);
            const tone = face(steps.get(targetStep)?.app ?? '', steps.get(targetStep)?.kind)[1];
            const used = active(targetStep) && active(sourceStep);
            return (
              <g key={sourceStep + '-' + targetStep} className={'route pc-hue-' + tone} data-used={used}>
                <path d={edge.path} />
                {used && <circle cx={edge.x} cy={edge.y} r={3.4} />}
              </g>
            );
          })}
        </svg>
        {layout.nodes.map((box) => {
          const { id, x, y, w, h } = box;
          const step = steps.get(id);
          const last = visits.get(id);
          const result = run && last;
          const label = flow.edges.find((edge) => edge.targetStep === id)?.label;
          const title = step?.title || flow.start?.title || '开始';
          const note = step
            ? last
              ? elapsed(last.startTime, last.endTime)
              : history
                ? '未执行'
                : kindWords[step.kind]
            : trigger(flow, run);
          const content = (
            <>
              <Chip app={step ? step.app : flow.start?.app || ''} kind={step?.kind} />
              <span className="node-text">
                <b>{title}</b>
                <small>{note}</small>
              </span>
            </>
          );
          return (
            <div
              key={id}
              className="node-place"
              data-small={w < 128}
              data-state={stage(id)}
              data-used={active(id)}
              data-selected={selected === id}
              style={{ left: x, top: y, width: w, height: h }}
            >
              {label && (
                <span className="branch" title={label}>
                  {label}
                </span>
              )}
              {!step ? (
                <div className="trigger">{content}</div>
              ) : (
                <Button
                  kind="quiet"
                  title={nodeMethod(step)}
                  onClick={() => (onStep && result ? onStep(id) : setDetail(step))}
                >
                  {content}
                  {result && <StepMark state={result.state} />}
                </Button>
              )}
            </div>
          );
        })}
      </div>
      {detail && (
        <Dialog open title={detail.title} onClose={() => setDetail(undefined)}>
          <StepInfo step={detail} />
          {flow.edges
            .filter((edge) => edge.sourceStep === detail.step && edge.label)
            .map((edge) => (
              <p key={edge.targetStep} className="branch-to">
                {edge.label} → {steps.get(edge.targetStep)?.title}
              </p>
            ))}
        </Dialog>
      )}
    </>
  );
}
