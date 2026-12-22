import { Button, Select } from '@ziyixi/ui-kit';
import type { Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import type { UsageBucket } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import { modelLabel, modelName } from './format';
import { CALLERS, callerLabel } from './names';
import type { Outcome, RequestFilters } from './requests';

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
  filters,
  models,
  buckets,
  onChange,
}: {
  filters: RequestFilters;
  models: readonly Model[];
  buckets: readonly UsageBucket[];
  onChange: (value: RequestFilters) => void;
}) {
  const apps = present(CALLERS, [filters.app, ...buckets.map((bucket) => bucket.app)]);
  const used = present(
    models.map((model) => model.id ?? ''),
    [filters.model, ...buckets.map((bucket) => bucket.model)],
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
        value={filters.app}
        options={[{ value: '', label: '全部应用' }, ...apps.map((app) => ({ value: app, label: callerLabel(app) }))]}
        onChange={(app) => onChange({ ...filters, app })}
      />
      <Select
        label="模型"
        size="s"
        value={filters.model}
        options={[{ value: '', label: '全部模型' }, ...used.map((id) => ({ value: id, label: nameOf(id) }))]}
        onChange={(model) => onChange({ ...filters, model })}
      />
      <Select<Outcome>
        label="结果"
        size="s"
        value={filters.state}
        options={OUTCOMES}
        onChange={(state) => onChange({ ...filters, state })}
      />
      {(filters.app || filters.model || filters.state) && (
        <Button size="s" kind="quiet" onClick={() => onChange({ ...filters, app: '', model: '', state: '' })}>
          清除筛选
        </Button>
      )}
    </div>
  );
}
