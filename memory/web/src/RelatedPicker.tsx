/** Picks up to RELATED_MAX linked memories using @ziyixi/ui-kit controls (TextField + Tag + Button). */
import type { Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { Button, KitIcon, Tag, TextField } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import { holds, idOf, RELATED_MAX, says } from './model.ts';

interface RelatedPickerProps {
  readonly selfId: string;
  readonly memories: readonly Memory[];
  readonly selected: readonly string[];
  readonly onChange: (next: string[]) => void;
}

const SUGGESTION_MAX = 6;

export function RelatedPicker({ selfId, memories, selected, onChange }: RelatedPickerProps) {
  const [query, setQuery] = useState('');
  const byId = useMemo(() => new Map(memories.map((item) => [idOf(item), item])), [memories]);
  const chosen = useMemo(() => new Set(selected), [selected]);
  const full = selected.length >= RELATED_MAX;

  const suggestions = useMemo(() => {
    const trimmed = query.trim();
    if (trimmed === '' || full) return [];
    return memories
      .filter((item) => {
        const id = idOf(item);
        return id !== selfId && !chosen.has(id) && says(item, trimmed);
      })
      .sort((a, b) => Number(!holds(a)) - Number(!holds(b)) || idOf(a).localeCompare(idOf(b)))
      .slice(0, SUGGESTION_MAX);
  }, [query, full, memories, selfId, chosen]);

  const add = (id: string) => {
    if (full || chosen.has(id) || id === selfId) return;
    onChange([...selected, id].sort());
    setQuery('');
  };

  const remove = (id: string) => {
    onChange(selected.filter((item) => item !== id));
  };

  return (
    <div className="related-picker">
      <TextField
        label={`关联记忆（${String(selected.length)} / ${String(RELATED_MAX)}）`}
        icon={<KitIcon name="search" />}
        placeholder={full ? '已达上限' : '搜名称或内容添加关联'}
        disabled={full}
        value={query}
        onChange={setQuery}
      />
      {selected.length === 0 ? null : (
        <div className="related-tags">
          {selected.map((id) => {
            const target = byId.get(id);
            const label = target === undefined ? id : target.summary;
            const inactive = target !== undefined && !holds(target);
            return (
              <Tag key={id} tone="outline" onRemove={() => remove(id)} removeLabel={`移除关联 ${label}`}>
                {inactive ? `${label}（已停用）` : label}
              </Tag>
            );
          })}
        </div>
      )}
      {suggestions.length === 0 ? null : (
        <ul className="related-suggestions" aria-label="可关联记忆">
          {suggestions.map((item) => {
            const id = idOf(item);
            return (
              <li key={id}>
                <Button size="s" kind="quiet" onClick={() => add(id)}>
                  + {item.summary}
                  {holds(item) ? '' : '（已停用）'}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
