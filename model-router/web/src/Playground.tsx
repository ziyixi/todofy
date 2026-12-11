import { Play, Plus, Trash2 } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type {
  GenerateRequest,
  Generation,
  Instruction,
  Model,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import type { RouterApi } from './api';
import { Failure, GenerationOutput, Status, UsageDetails } from './components';
import { modelLabel, modelName, providerLabel, requestId } from './format';

export interface PlaygroundDraft {
  request?: GenerateRequest;
  sourceRequest?: string;
}
function validateSchema(text: string): string | null {
  if (!text.trim()) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'boolean' || (value !== null && typeof value === 'object' && !Array.isArray(value))
      ? null
      : 'JSON Schema 需为对象或布尔值。';
  } catch {
    return 'JSON Schema 格式无效，请检查 JSON。';
  }
}

interface DraftFields {
  input: string;
  instructions: Instruction[];
  effort: string;
  maxOutput: string;
  schema: string;
  allowFallback: boolean;
}

/** The flat request the form sends: only the options the model takes and the operator set. */
function requestOf(
  model: Model & { id: string },
  fields: DraftFields,
  original: GenerateRequest | undefined,
): GenerateRequest {
  const { input, instructions, effort, maxOutput, schema, allowFallback } = fields;
  return {
    model: model.id,
    input,
    instructions: instructions.filter((block) => block.text?.trim()),
    ...(model.efforts?.includes(effort) ? { effort } : {}),
    ...(maxOutput ? { max_output_tokens: Number(maxOutput) } : {}),
    ...(schema.trim() ? { output_schema_json: schema.trim() } : {}),
    ...(allowFallback ? { allow_fallback: true } : {}),
    ...(original?.timeout_ms ? { timeout_ms: original.timeout_ms } : {}),
  };
}

function ModelSelect({
  models,
  textModels,
  selectedId,
  selected,
  disabled,
  onChange,
}: {
  models: readonly Model[];
  textModels: readonly Model[];
  selectedId: string;
  selected: Model | undefined;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  return (
    <label>
      模型
      <select
        aria-label="模型"
        value={selectedId || selected?.id || ''}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        required
      >
        {!textModels.length && <option value="">暂无文本模型</option>}
        {selectedId && !selected && (
          <option value={selectedId}>
            {providerLabel(models.find((model) => model.id === selectedId)?.provider)} · {modelName(selectedId)}
            （此处不可运行）
          </option>
        )}
        {textModels.map((model) => (
          <option key={model.id} value={model.id}>
            {modelLabel(model)}
            {!model.configured ? '（未配置）' : ''}
          </option>
        ))}
      </select>
    </label>
  );
}

function ModelHint({ selected }: { selected: Model }) {
  return (
    <div className="model-hint small muted">
      <span>{providerLabel(selected.provider)}</span>
      <code>{selected.id}</code>
      {!selected.configured && <span className="danger-text">连接未配置，暂不可运行。</span>}
    </div>
  );
}

function EffortSelect({
  efforts,
  effort,
  disabled,
  onChange,
}: {
  efforts: readonly string[];
  effort: string;
  disabled: boolean;
  onChange: (effort: string) => void;
}) {
  return (
    <label>
      推理强度
      <select
        value={efforts.includes(effort) ? effort : ''}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
      >
        <option value="">默认</option>
        {efforts.map((value) => (
          <option key={value} value={value}>
            {value}
          </option>
        ))}
      </select>
    </label>
  );
}

function InstructionFields({
  formId,
  instructions,
  setInstructions,
  disabled,
}: {
  formId: string;
  instructions: Instruction[];
  setInstructions: (update: (current: Instruction[]) => Instruction[]) => void;
  disabled: boolean;
}) {
  function updateInstruction(index: number, update: Partial<Instruction>) {
    setInstructions((current) =>
      current.map((block, position) => (position === index ? { ...block, ...update } : block)),
    );
  }
  return (
    <fieldset className="instruction-fieldset" disabled={disabled}>
      <legend>
        Instructions <span className="muted">可选</span>
      </legend>
      {instructions.map((block, index) => (
        <div className="instruction-block" key={index}>
          <label className="visually-hidden" htmlFor={`${formId}-instruction-${index}`}>
            Instructions {index + 1}
          </label>
          <textarea
            id={`${formId}-instruction-${index}`}
            rows={3}
            value={block.text ?? ''}
            onChange={(event) => updateInstruction(index, { text: event.target.value })}
            placeholder="说明模型应如何处理输入"
          />
          <div className="instruction-actions">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={block.cache ?? false}
                onChange={(event) => updateInstruction(index, { cache: event.target.checked })}
              />
              稳定内容，可用于提示缓存
            </label>
            {instructions.length > 1 && (
              <button
                type="button"
                className="icon-button"
                aria-label={`删除 Instructions ${index + 1}`}
                onClick={() => setInstructions((current) => current.filter((_, position) => position !== index))}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </div>
      ))}
      <button
        type="button"
        className="text-button"
        onClick={() => setInstructions((current) => [...current, { text: '' }])}
      >
        <Plus size={14} />
        添加指令块
      </button>
    </fieldset>
  );
}

function SchemaEditor({
  formId,
  schema,
  open,
  disabled,
  onChange,
}: {
  formId: string;
  schema: string;
  open: boolean;
  disabled: boolean;
  onChange: (schema: string) => void;
}) {
  return (
    <details className="schema-editor" open={open}>
      <summary>
        JSON Schema <span className="muted small">可选，留空返回文本</span>
      </summary>
      <label className="visually-hidden" htmlFor={`${formId}-schema`}>
        JSON Schema
      </label>
      <textarea
        id={`${formId}-schema`}
        className="mono"
        rows={6}
        value={schema}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        placeholder={'{ "type": "object", "properties": { … } }'}
      />
    </details>
  );
}

function AdvancedOptions({
  open,
  maxOutput,
  allowFallback,
  disabled,
  onMaxOutput,
  onAllowFallback,
}: {
  open: boolean;
  maxOutput: string;
  allowFallback: boolean;
  disabled: boolean;
  onMaxOutput: (value: string) => void;
  onAllowFallback: (value: boolean) => void;
}) {
  return (
    <details className="advanced-options" open={open}>
      <summary>其他选项</summary>
      <label>
        最大输出 token
        <input
          type="number"
          min="1"
          step="1"
          placeholder="默认"
          value={maxOutput}
          onChange={(event) => onMaxOutput(event.target.value)}
          disabled={disabled}
        />
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={allowFallback}
          onChange={(event) => onAllowFallback(event.target.checked)}
          disabled={disabled}
        />
        允许供应商原生回退
      </label>
    </details>
  );
}

function PlaygroundResult({
  pending,
  data,
  error,
  provider,
}: {
  pending: boolean;
  data: Generation | undefined;
  error: Error | null;
  provider: string | undefined;
}) {
  return (
    <section className="panel playground-result" aria-label="推理结果" aria-busy={pending}>
      <div className="section-heading">
        <h2>结果</h2>
        {data && <Status state={data.error ? 'failed' : 'succeeded'} />}
      </div>
      {pending && (
        <p className="notice subtle" role="status">
          正在等待完整结果。此请求只运行模型推理。
        </p>
      )}
      {error && <Failure error={error} />}
      {!data && !pending && !error && (
        <div className="empty-state">
          <Play size={25} aria-hidden="true" />
          <h3>运行后在这里查看结果</h3>
          <p>输入、输出保留 7 天，请求元数据保留 90 天。</p>
        </div>
      )}
      {data && (
        <div className="result-content">
          <GenerationOutput generation={data} />
          <dl className="facts compact">
            <dt>执行模型</dt>
            <dd>
              {providerLabel(provider)} · {modelName(data.model)}
            </dd>
            <dt>请求记录</dt>
            <dd>
              <a className="record-link" href={`#/${data.name}`}>
                {requestId(data.name)}
              </a>
            </dd>
          </dl>
          <UsageDetails usage={data.usage} />
        </div>
      )}
    </section>
  );
}

function CopiedNotice({ sourceRequest, conversation }: { sourceRequest: string; conversation: boolean }) {
  return (
    <p className="notice subtle small">
      已复制请求 {sourceRequest}。运行后会创建新的单次推理
      {conversation ? '，不会继承原会话上下文' : ''}。
    </p>
  );
}

function FormFooter({ pending, runnable }: { pending: boolean; runnable: boolean }) {
  return (
    <div className="form-footer">
      <span className="small muted">⌘ / Ctrl + Enter 运行</span>
      <button type="submit" className="primary" disabled={pending || !runnable}>
        <Play size={15} aria-hidden="true" />
        {pending ? '推理中…' : '运行推理'}
      </button>
    </div>
  );
}

/** The form's starting values from a copied request. */
function startOf(original: GenerateRequest | undefined) {
  return {
    model: original?.model ?? '',
    instructions: original?.instructions?.length ? [...original.instructions] : [{ text: '' }],
    input: original?.input ?? '',
    effort: original?.effort ?? '',
    maxOutput: original?.max_output_tokens?.toString() ?? '',
    allowFallback: original?.allow_fallback ?? false,
    schema: original?.output_schema_json ?? '',
  };
}

/** Which optional sections a copied request opens, and whether it came from a conversation. */
function openedBy(original: GenerateRequest | undefined) {
  return {
    schemaOpen: Boolean(original?.output_schema_json),
    advancedOpen: Boolean(original?.max_output_tokens || original?.allow_fallback),
    conversation: Boolean(original?.conversation),
  };
}

function InputField({
  formId,
  input,
  disabled,
  onChange,
}: {
  formId: string;
  input: string;
  disabled: boolean;
  onChange: (input: string) => void;
}) {
  return (
    <div className="field">
      <label htmlFor={`${formId}-input`}>输入</label>
      <textarea
        id={`${formId}-input`}
        rows={8}
        value={input}
        onChange={(event) => onChange(event.target.value)}
        required
        disabled={disabled}
        placeholder="输入文本，或序列化的 JSON"
      />
    </div>
  );
}

/** The form's fields; changing the model clears the options that belong to the previous one. */
function usePlaygroundFields(original: GenerateRequest | undefined) {
  const start = startOf(original);
  const [selectedId, setSelectedId] = useState(start.model);
  const [instructions, setInstructions] = useState<Instruction[]>(start.instructions);
  const [input, setInput] = useState(start.input);
  const [effort, setEffort] = useState(start.effort);
  const [maxOutput, setMaxOutput] = useState(start.maxOutput);
  const [allowFallback, setAllowFallback] = useState(start.allowFallback);
  const [schema, setSchema] = useState(start.schema);
  const [validation, setValidation] = useState<string | null>(null);
  function changeModel(id: string) {
    setSelectedId(id);
    setEffort('');
    setMaxOutput('');
    setAllowFallback(false);
    setValidation(null);
  }
  function changeSchema(value: string) {
    setSchema(value);
    setValidation(null);
  }
  const fields: DraftFields = { input, instructions, effort, maxOutput, schema, allowFallback };
  return {
    selectedId,
    fields,
    validation,
    changeModel,
    changeSchema,
    setInstructions,
    setInput,
    setEffort,
    setMaxOutput,
    setAllowFallback,
    setValidation,
  };
}

export function Playground({
  models,
  api,
  initial = {},
  onGenerated,
}: {
  models: readonly Model[];
  api: RouterApi;
  initial?: PlaygroundDraft;
  onGenerated: () => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const formId = useId();
  const original = initial.request;
  const draft = usePlaygroundFields(original);
  const { selectedId, fields, validation } = draft;
  const opened = openedBy(original);
  const textModels = models.filter((model) => model.kind === 'text');
  const selected = textModels.find((model) => model.id === selectedId) ?? (!selectedId ? textModels[0] : undefined);
  const generate = useMutation({
    mutationFn: (request: GenerateRequest) => api.generate(request),
    retry: false,
    onSuccess: onGenerated,
  });
  const resultProvider = models.find((model) => model.id === generate.variables?.model)?.provider;
  const pending = generate.isPending;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !selected?.configured || !selected.id || !fields.input.trim()) return;
    const schemaError = validateSchema(fields.schema);
    if (schemaError) {
      draft.setValidation(schemaError);
      return;
    }
    draft.setValidation(null);
    generate.mutate(requestOf({ ...selected, id: selected.id }, fields, original));
  }
  function shortcut(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      form.current?.requestSubmit();
    }
  }
  return (
    <div className="playground-layout">
      <section className="panel playground-form">
        <div className="section-heading">
          <div>
            <h2>新推理</h2>
            <p className="small muted">请求来源由登录身份确定。</p>
          </div>
          <span className="tag">仅运行推理</span>
        </div>
        {initial.sourceRequest && (
          <CopiedNotice sourceRequest={initial.sourceRequest} conversation={opened.conversation} />
        )}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the form only listens for the Ctrl or Cmd+Enter shortcut that keystrokes in its own focusable fields bubble up. */}
        <form ref={form} onSubmit={submit} onKeyDown={shortcut}>
          <p className="small muted">
            API 调用消耗所选供应商的额度，Codex 使用订阅额度。此处只运行推理，不执行应用业务操作。
          </p>
          <ModelSelect
            models={models}
            textModels={textModels}
            selectedId={selectedId}
            selected={selected}
            disabled={pending}
            onChange={draft.changeModel}
          />
          {selected && <ModelHint selected={selected} />}
          {selected?.efforts?.length ? (
            <EffortSelect
              efforts={selected.efforts}
              effort={fields.effort}
              disabled={pending}
              onChange={draft.setEffort}
            />
          ) : null}
          <InstructionFields
            formId={formId}
            instructions={fields.instructions}
            setInstructions={draft.setInstructions}
            disabled={pending}
          />
          <InputField formId={formId} input={fields.input} disabled={pending} onChange={draft.setInput} />
          <SchemaEditor
            formId={formId}
            schema={fields.schema}
            open={opened.schemaOpen}
            disabled={pending}
            onChange={draft.changeSchema}
          />
          <AdvancedOptions
            open={opened.advancedOpen}
            maxOutput={fields.maxOutput}
            allowFallback={fields.allowFallback}
            disabled={pending}
            onMaxOutput={draft.setMaxOutput}
            onAllowFallback={draft.setAllowFallback}
          />
          {validation && (
            <p role="alert" className="danger-text small">
              {validation}
            </p>
          )}
          <FormFooter pending={pending} runnable={Boolean(selected?.configured) && fields.input.trim() !== ''} />
        </form>
      </section>
      <PlaygroundResult pending={pending} data={generate.data} error={generate.error} provider={resultProvider} />
    </div>
  );
}
