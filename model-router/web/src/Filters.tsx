import { Button, Select } from '@ziyixi/ui-kit';
import type { Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import type { UsageBucket } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import { modelLabel, modelName } from './format';
import { CALLERS, callerLabel } from './names';
import type { Choice, Outcome } from './requests';

const OUTCOMES = [
  { value: '', label: '全部结果' },
  { value: 'succeeded', label: '成功' },
  { value: 'unsuccessful', label: '没有成功' },
  { value: 'running', label: '还在进行' },
] as const satisfies readonly { value: Outcome; label: string }[];

/** The callers and models there is something of, the known ones first in their order. */
function present(known: readonly string[], found: Iterable<string | undefined>): string[] {
  const seen = new Set([...found].filter((id): id is string => Boolean(id)));
  return [...known.filter((id) => seen.has(id)), ...[...seen].filter((id) => !known.includes(id)).sort()];
}

/** Who asked, which model and how it ended; a choice counts at once. */
export function Filters({
  choice,
  models,
  buckets,
  onChange,
}: {
  choice: Choice;
  models: readonly Model[];
  buckets: readonly UsageBucket[];
  onChange: (choice: Choice) => void;
}) {
  const apps = present(CALLERS, [choice.app, ...buckets.map((bucket) => bucket.app)]);
  const used = present(
    models.map((model) => model.id ?? ''),
    [choice.model, ...buckets.map((bucket) => bucket.model)],
  );
  const nameOf = (id: string) => {
    const model = models.find((each) => each.id === id);
    return model ? modelLabel(model) : modelName(id);
  };
  return (
    <div className="request-filters" role="group" aria-label="筛选请求">
      <Select
        label="应用"
        size="s"
        value={choice.app}
        options={[{ value: '', label: '全部应用' }, ...apps.map((app) => ({ value: app, label: callerLabel(app) }))]}
        onChange={(app) => onChange({ ...choice, app })}
      />
      <Select
        label="模型"
        size="s"
        value={choice.model}
        options={[{ value: '', label: '全部模型' }, ...used.map((id) => ({ value: id, label: nameOf(id) }))]}
        onChange={(model) => onChange({ ...choice, model })}
      />
      <Select<Outcome>
        label="结果"
        size="s"
        value={choice.state}
        options={OUTCOMES}
        onChange={(state) => onChange({ ...choice, state })}
      />
      {(choice.app || choice.model || choice.state) && (
        <Button size="s" kind="quiet" onClick={() => onChange({ ...choice, app: '', model: '', state: '' })}>
          清除筛选
        </Button>
      )}
    </div>
  );
}
