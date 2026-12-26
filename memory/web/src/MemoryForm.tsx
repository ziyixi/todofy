/** Writes a new memory or corrects one. What the owner writes here is their own word: it becomes the quote too. */
import { Memory_Kind as Kind, type Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { SaveMemoryResponse_Outcome as Outcome } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { Button, Checkbox, DateField, Dialog, Segmented, TextArea, TextField } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { saveMemory, type Save } from './api.ts';
import { useChange } from './change.ts';
import { idOf, KINDS, kindWord, newId, topicsOf } from './model.ts';
import { RelatedPicker } from './RelatedPicker.tsx';

const SUMMARY_MAX = 200;
const TOPIC_MAX = 20;
const DETAIL_MAX = 4000;

interface Draft {
  readonly summary: string;
  readonly topic: string;
  readonly kind: Kind;
  readonly detail: string;
  readonly cues: string;
  readonly related: readonly string[];
  readonly lastDay: string;
  readonly newsletter: boolean;
}

const EMPTY: Draft = {
  summary: '',
  topic: '',
  kind: Kind.PREFERENCE,
  detail: '',
  cues: '',
  related: [],
  lastDay: '',
  newsletter: false,
};

const draftOf = (memory: Memory): Draft => ({
  ...memory,
  cues: memory.cues.join('、'),
  related: [...memory.related],
});

const cuesOf = (text: string): string[] =>
  text
    .split(/[、,，;；\n]/)
    .map((cue) => cue.trim())
    .filter(Boolean);

/** What the save gives: everything the form shows, and the words as the owner's when they changed. */
function saveOf(draft: Draft, memory: Memory | null, memoryId: string): Save {
  const cues = cuesOf(draft.cues);
  const summary = draft.summary.trim();
  const clearedLists = [
    ...(cues.length === 0 ? ['cues'] : []),
    ...(draft.related.length === 0 && (memory?.related.length ?? 0) > 0 ? ['related'] : []),
  ];
  return {
    ...draft,
    memoryId,
    summary,
    cues,
    related: [...draft.related],
    clearedLists,
    ...(summary === memory?.summary ? {} : { quote: summary }),
    ...(memory === null ? { separate: true } : { etag: memory.etag }),
  };
}

interface FormProps {
  /** The memory to correct; null for a new one. */
  readonly memory: Memory | null;
  readonly memories: readonly Memory[];
  readonly now: number;
  readonly onClose: () => void;
}

export function MemoryForm({ memory: current, memories, now, onClose }: FormProps) {
  // The address keys the form. Refreshing the list must not give an open draft a newer revision.
  const [memory] = useState(current);
  const [draft, setDraft] = useState(() => (memory === null ? EMPTY : draftOf(memory)));
  const set = (part: Partial<Draft>) => setDraft((before) => ({ ...before, ...part }));
  const save = useChange(
    () => {
      const taken = new Set(memories.map(idOf));
      return saveMemory(saveOf(draft, memory, memory === null ? newId(draft.summary, taken, now) : idOf(memory)));
    },
    ({ outcome }) => {
      if (outcome !== Outcome.NOT_SAVED_SIMILAR) onClose();
    },
  );
  const ready = draft.summary.trim() !== '' && draft.topic.trim() !== '';
  return (
    <Dialog
      open
      size="l"
      title={memory === null ? '记一条' : '修改'}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={!ready || save.isPending} onClick={() => save.mutate()}>
            保存
          </Button>
        </>
      }
    >
      <div className="form">
        <TextArea
          label="一句话说清楚"
          rows={2}
          maxLength={SUMMARY_MAX}
          value={draft.summary}
          onChange={(summary) => set({ summary })}
          placeholder="比如：早上十点以前不开会"
          data-autofocus
        />
        <div className="form-row">
          <TextField
            label="主题"
            maxLength={TOPIC_MAX}
            value={draft.topic}
            onChange={(topic) => set({ topic })}
            placeholder="比如：日程"
          />
          <Segmented
            label="算哪一类"
            value={draft.kind}
            options={KINDS.map((kind) => ({ value: kind, label: kindWord(kind) }))}
            onChange={(kind) => set({ kind })}
          />
        </div>
        <p className="quiet topics">
          已有的主题：
          {topicsOf(memories).map(({ name }) => (
            <Button key={name} size="s" kind="quiet" onClick={() => set({ topic: name })}>
              {name}
            </Button>
          ))}
        </p>
        <TextArea
          label="还要补充的（可以不写）"
          rows={4}
          maxLength={DETAIL_MAX}
          value={draft.detail}
          onChange={(detail) => set({ detail })}
        />
        <TextField
          label="什么时候该想起它（几个词，用顿号隔开）"
          value={draft.cues}
          onChange={(cues) => set({ cues })}
          placeholder="比如：会议、约时间、meeting"
        />
        <RelatedPicker
          selfId={memory === null ? '' : idOf(memory)}
          memories={memories}
          selected={draft.related}
          onChange={(related) => set({ related })}
        />
        <div className="form-row">
          <DateField
            label="最后一天"
            showLabel
            clearable
            placeholder="一直算数"
            value={draft.lastDay}
            onChange={(lastDay) => set({ lastDay })}
          />
          <Checkbox checked={draft.newsletter} onChange={(newsletter) => set({ newsletter })}>
            每日简报也看这条
          </Checkbox>
        </div>
      </div>
    </Dialog>
  );
}
