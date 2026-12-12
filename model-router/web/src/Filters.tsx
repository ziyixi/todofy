import { Filter, RotateCcw } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import { Select, TextField } from '@ziyixi/ui-kit';
import type { RequestFilters, TimeRange } from './api';
import { modelLabel, stateLabel } from './format';

export function defaultFilters(): RequestFilters {
  return { days: 7, app: '', model: '', state: '', toTime: new Date().toISOString() };
}

export function Filters({
  filters,
  models,
  onChange,
  showState = true,
  utcDays = false,
}: {
  filters: RequestFilters;
  models: readonly Model[];
  onChange: (value: RequestFilters) => void;
  showState?: boolean;
  utcDays?: boolean;
}) {
  const [draft, setDraft] = useState(filters);
  function apply(event: FormEvent) {
    event.preventDefault();
    const value = { ...draft, app: draft.app.trim(), toTime: new Date().toISOString() };
    setDraft(value);
    onChange(value);
  }
  function reset() {
    const value = defaultFilters();
    setDraft(value);
    onChange(value);
  }
  return (
    <form className="filters" onSubmit={apply} aria-label="筛选请求">
      <Select<TimeRange>
        label="时间"
        showLabel
        value={draft.days}
        options={[
          { value: 1, label: utcDays ? '今天（UTC）' : '最近 24 小时' },
          { value: 7, label: utcDays ? '近 7 个 UTC 日' : '最近 7 天' },
          { value: 30, label: utcDays ? '近 30 个 UTC 日' : '最近 30 天' },
          { value: 90, label: utcDays ? '近 90 个 UTC 日' : '最近 90 天' },
        ]}
        onChange={(days) => setDraft({ ...draft, days })}
      />
      <TextField
        label="应用"
        value={draft.app}
        onChange={(app) => setDraft({ ...draft, app })}
        placeholder="全部应用"
      />
      <Select
        label="模型"
        showLabel
        value={draft.model}
        options={[
          { value: '', label: '全部模型' },
          ...models.map((model) => ({ value: model.id ?? '', label: modelLabel(model) })),
        ]}
        onChange={(model) => setDraft({ ...draft, model })}
      />
      {showState && (
        <Select
          label="状态"
          showLabel
          value={draft.state}
          options={[
            { value: '', label: '全部状态' },
            ...['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].map((value) => ({
              value,
              label: stateLabel(value),
            })),
          ]}
          onChange={(state) => setDraft({ ...draft, state })}
        />
      )}
      <button type="submit">
        <Filter size={14} aria-hidden="true" />
        应用筛选
      </button>
      {(draft.app || draft.model || draft.state || draft.days !== 7) && (
        <button type="button" className="icon-button" aria-label="重置筛选" onClick={reset}>
          <RotateCcw size={15} />
        </button>
      )}
    </form>
  );
}
