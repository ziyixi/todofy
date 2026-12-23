/**
 * One request in the page's one window: how it went beside its caller's other calls, what it used, and what was written
 * and read, one text at a time, as long as the Router keeps them.
 */
import { ArrowUpRight } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { dayWords, clock, type Drawing } from '@ziyixi/ui-charts';
import { Chart, Detail } from '@ziyixi/ui-charts/react';
import { Button, Segmented } from '@ziyixi/ui-kit';
import { Fragment, useMemo, useState } from 'react';
import type { Generation, Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import type { CallSpeed, RequestRecord } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import type { RouterApi } from './api';
import { CodeBlock, Failure, GenerationError, Loading, UsageDetails } from './components';
import { duration, modelName, providerLabel, requestId, seconds, stateLabel, time } from './format';
import { callerLabel, featureLabel, modelShortName } from './names';
import type { PlaygroundDraft } from './Playground';
import { manyWords, speedBars, timed, tokenBars } from './requests';

/** One sentence that says what it was. */
function lead(record: RequestRecord, models: readonly Model[]): string {
  const took = timed(record);
  return [
    ...(record.feature ? [featureLabel(record.feature)] : []),
    ...(manyWords(record) ? [manyWords(record)] : []),
    `用的是 ${modelShortName(record.generation?.model ?? '', models)}`,
    ...(took === undefined ? [] : [`花了 ${seconds(took)}`]),
    stateLabel(record.state),
  ].join('，');
}

function Charts({ record, speed }: { record: RequestRecord; speed: CallSpeed | undefined }) {
  const charts = useMemo(
    () =>
      [
        { title: '用了多久', drawing: speedBars(record, speed) },
        { title: '用了多少 token', drawing: tokenBars(record.generation?.usage) },
      ].filter((chart): chart is { title: string; drawing: Drawing } => chart.drawing !== null),
    [record, speed],
  );
  return (
    <div className="pc-detail-columns">
      {charts.map(({ title, drawing }) => (
        <section key={title}>
          <h3>{title}</h3>
          <Chart drawing={drawing} />
        </section>
      ))}
    </div>
  );
}

interface Text {
  name: string;
  text: string | undefined;
  json?: boolean;
}

/** What was written and read; the answer first. */
function textsOf({ request, generation }: RequestRecord): Text[] {
  const own = generation ?? {};
  return [
    { name: '输出', text: own.output, json: true },
    { name: '输入', text: request?.input },
    ...(request?.instructions ?? []).map((block, index, all) => ({
      name: all.length > 1 ? `指令 ${String(index + 1)}` : '指令',
      text: block.text,
    })),
    ...(request?.output_schema_json ? [{ name: 'JSON Schema', text: request.output_schema_json, json: true }] : []),
    {
      name: '选项',
      json: true,
      text: JSON.stringify({
        effort: request?.effort,
        max_output_tokens: request?.max_output_tokens,
        allow_fallback: request?.allow_fallback,
        conversation: request?.conversation,
        timeout_ms: request?.timeout_ms,
        cached_instructions: request?.instructions?.filter((block) => block.cache).length || undefined,
      }),
    },
    ...(own.observations ? [{ name: '实际观测', text: JSON.stringify(own.observations), json: true }] : []),
  ];
}

function Contents({ record }: { record: RequestRecord }) {
  const texts = textsOf(record);
  const [shown, setShown] = useState(() => (record.generation?.output ? '输出' : '输入'));
  const text = texts.find((each) => each.name === shown) ?? texts[0];
  return (
    <section className="request-contents">
      <Segmented
        label="看哪一段"
        size="s"
        options={texts.map(({ name }) => ({ value: name, label: name }))}
        value={text?.name ?? ''}
        onChange={setShown}
      />
      {text && <CodeBlock key={text.name} title={text.name} text={text.text} json={text.json === true} />}
    </section>
  );
}

/** The exact names and times behind the sentence. */
function Facts({ record, generation }: { record: RequestRecord; generation: Generation }) {
  const provider = providerLabel(record.provider);
  const asked = record.request?.model;
  const took = record.batch ? record.duration_ms : timed(record);
  const facts: [string, string][] = [
    ['调用方', `${record.app || '未提供'}，由身份认证确定`],
    ['执行模型', `${provider} · ${modelName(generation.model)}`],
    ...(asked && asked !== generation.model ? [['原请求模型', asked] as [string, string]] : []),
    ['服务报告模型', record.reported_model || '未提供'],
    ...(generation.contributing_models?.length
      ? [['参与输出的模型', generation.contributing_models.join('，')] as [string, string]]
      : []),
    ['开始', time(record.started_at)],
    ['完成', time(record.completed_at)],
    ...(took === undefined ? [] : [['耗时', duration(took)] as [string, string]]),
    ...(record.content_expire_time ? [['内容到期', time(record.content_expire_time)] as [string, string]] : []),
    ['编号', requestId(generation.name)],
  ];
  return (
    <dl className="facts">
      {facts.map(([name, value]) => (
        <Fragment key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function Request({
  record,
  models,
  speeds,
  onCopy,
}: {
  record: RequestRecord;
  models: readonly Model[];
  speeds: readonly CallSpeed[];
  onCopy: (draft: PlaygroundDraft) => void;
}) {
  const generation = record.generation ?? {};
  const kept = record.content_available === true;
  const request = kept ? record.request : undefined;
  return (
    <>
      <p className="pc-detail-lead">{lead(record, models)}。</p>
      {generation.error && <GenerationError error={generation.error} />}
      <Charts record={record} speed={speeds.find((speed) => speed.app === record.app)} />
      <div className="request-contents-head">
        <h3>内容</h3>
        <Button
          size="s"
          kind="quiet"
          icon={<ArrowUpRight size={14} aria-hidden="true" />}
          disabled={!request}
          onClick={() => {
            if (request)
              onCopy({
                request: { ...request, model: request.model || generation.model },
                sourceRequest: requestId(generation.name),
              });
          }}
        >
          复制到试运行
        </Button>
      </div>
      {kept ? (
        <Contents record={record} />
      ) : (
        <p className="muted small" role="status">
          {record.content_expire_time
            ? '内容已到期或暂不可用：读入和写出的内容留 7 天，其余留 90 天。'
            : '这个应用的读入和写出不留，只记用量。'}
        </p>
      )}
      <h3>用量和细节</h3>
      <div className="pc-detail-columns">
        <UsageDetails usage={generation.usage} />
        <Facts record={record} generation={generation} />
      </div>
    </>
  );
}

export function RequestDetail({
  name,
  api,
  models,
  speeds,
  onClose,
  onCopy,
}: {
  name: string;
  api: RouterApi;
  models: readonly Model[];
  speeds: readonly CallSpeed[];
  onClose: () => void;
  onCopy: (draft: PlaygroundDraft) => void;
}) {
  const query = useQuery({ queryKey: ['router-request', name], queryFn: () => api.getRequest(name) });
  const record = query.data;
  const started = Date.parse(record?.started_at ?? '');
  const title = record ? `${callerLabel(record.app)}，${dayWords(started)} ${clock(started)}` : '请求';
  return (
    <Detail title={title} onClose={onClose}>
      {query.isPending && <Loading>正在读取此请求…</Loading>}
      {query.error && <Failure error={query.error} retry={() => void query.refetch()} />}
      {record && <Request record={record} models={models} speeds={speeds} onCopy={onCopy} />}
    </Detail>
  );
}
