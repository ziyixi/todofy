/** Every memory by topic: to look through, to search and to open. */
import type { Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { Button, KitIcon, Segmented, Select, Tag, TextField } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { dayWord, timeWord } from './format.ts';
import { holding, holds, idOf, kindWord, says, topicsOf, writerWord } from './model.ts';

export const ALL_TOPICS = '';

function MemoryRow({ memory, now, open }: { memory: Memory; now: number; open: () => void }) {
  return (
    <li>
      <button type="button" className="memory" onClick={open}>
        <span className="memory-text">{memory.summary}</span>
        <span className="memory-marks">
          <Tag>{kindWord(memory.kind)}</Tag>
          {memory.related.length === 0 ? null : <Tag tone="outline">关联 {memory.related.length}</Tag>}
          {memory.quote === '' ? <Tag tone="outline">没有原话</Tag> : null}
          {memory.lastDay === '' ? null : <Tag tone="outline">到 {dayWord(memory.lastDay, now)}</Tag>}
          {memory.newsletter ? <Tag tone="outline">简报也看</Tag> : null}
        </span>
        <span className="memory-last">
          {writerWord(memory.writer)} · {timeWord(memory.updateTime, now)}
        </span>
      </button>
    </li>
  );
}

interface ListProps {
  readonly memories: readonly Memory[];
  readonly now: number;
  /** The one topic shown, or ALL_TOPICS. */
  readonly topic: string;
  readonly setTopic: (topic: string) => void;
  readonly open: (id: string) => void;
  readonly add: () => void;
}

export function MemoryList({ memories, now, topic, setTopic, open, add }: ListProps) {
  const [query, setQuery] = useState('');
  const [which, setWhich] = useState<'held' | 'past'>('held');
  const past = memories.filter((memory) => !holds(memory));
  const shown = (which === 'held' ? holding(memories) : past).filter(
    (memory) => (topic === ALL_TOPICS || memory.topic === topic) && says(memory, query),
  );
  const topics = topicsOf(memories).map(({ name }) => ({ value: name, label: name }));
  return (
    <section className="memories" aria-labelledby="memories-title">
      <div className="section-head">
        <h2 id="memories-title">全部记忆</h2>
        <Button kind="primary" onClick={add}>
          记一条
        </Button>
      </div>
      <div className="filters">
        <TextField
          aria-label="找一条"
          type="search"
          icon={<KitIcon name="search" />}
          placeholder="找一条"
          value={query}
          onChange={setQuery}
        />
        <Select
          label="主题"
          value={topic}
          options={[{ value: ALL_TOPICS, label: '所有主题' }, ...topics]}
          onChange={setTopic}
        />
        <Segmented
          label="看哪些"
          value={which}
          options={[
            { value: 'held', label: '算数的' },
            { value: 'past', label: `留底 ${String(past.length)}` },
          ]}
          onChange={setWhich}
        />
      </div>
      {shown.length === 0 ? <p className="quiet">没有这样的记忆。</p> : null}
      {topicsOf(shown).map(({ name, memories: held }) => (
        <section key={name} aria-label={name}>
          <h3 className="topic">
            {name} <small>{held.length} 条</small>
          </h3>
          <ul className="rows">
            {held.map((memory) => (
              <MemoryRow key={memory.name} memory={memory} now={now} open={() => open(idOf(memory))} />
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
