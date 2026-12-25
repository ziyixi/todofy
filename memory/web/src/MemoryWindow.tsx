/** One memory: what it says, where it comes from, every earlier wording with a way back, and what can be done to it. */
import { Memory_State as State, type Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { timeline } from '@ziyixi/ui-charts';
import { Chart, Detail, DetailRows } from '@ziyixi/ui-charts/react';
import { Button, LinkButton, Tag, useKit } from '@ziyixi/ui-kit';
import { useMemo } from 'react';
import { deleteMemory, rollbackMemory, saveMemory } from './api.ts';
import { useChange } from './change.ts';
import { chartStart, runOf } from './charts.ts';
import { dayWord, timeWord } from './format.ts';
import { backlinksOf, holds, idOf, kindWord, termsOf, writerWord, type Changes } from './model.ts';

interface WindowProps {
  readonly memory: Memory;
  readonly memories: readonly Memory[];
  readonly changes: Changes;
  readonly now: number;
  readonly open: (id: string) => void;
  readonly onClose: () => void;
  readonly onEdit: () => void;
}

const STATE_WORDS: Readonly<Partial<Record<State, string>>> = {
  [State.EXPIRED]: '到期了，不再给助理。',
  [State.RETIRED]: '作废了，不再给助理。',
};

const CHANGE_WORDS = ['', '记下', '改过', '作废', '恢复'] as const;

function Actions({ memory, onClose, onEdit }: Pick<WindowProps, 'memory' | 'onClose' | 'onEdit'>) {
  const { confirm, toast } = useKit();
  const memoryId = idOf(memory);
  const revive = useChange(() => saveMemory({ memoryId, retired: false }), onClose);
  const retire = useChange(
    () => saveMemory({ memoryId, retired: true, etag: memory.etag }),
    () => {
      onClose();
      toast({ message: '作废了，记录还留着', action: { label: '撤销', onAction: () => revive.mutate() } });
    },
  );
  const remove = useChange(() => deleteMemory(memory), onClose);
  const askRemove = async () => {
    const body = '连同它所有的历史一起删掉，找不回来。只是不再算数的话，作废就够了。';
    if (await confirm({ title: '永久删除这条记忆？', body, confirmLabel: '永久删除', danger: true })) remove.mutate();
  };
  return (
    <div className="actions">
      <Button kind="primary" onClick={onEdit}>
        修改
      </Button>
      {memory.state === State.RETIRED ? (
        <Button onClick={() => revive.mutate()}>重新算数</Button>
      ) : (
        <Button onClick={() => retire.mutate()}>作废</Button>
      )}
      <Button kind="danger-quiet" onClick={() => void askRemove()}>
        永久删除
      </Button>
    </div>
  );
}

function RelatedLinks({ memory, memories, open }: Pick<WindowProps, 'memory' | 'memories' | 'open'>) {
  const byId = useMemo(() => new Map(memories.map((item) => [idOf(item), item])), [memories]);
  const backlinks = useMemo(() => backlinksOf(memories, idOf(memory)), [memories, memory]);
  if (memory.related.length === 0 && backlinks.length === 0) return null;
  return (
    <section className="related-section" aria-label="关联记忆">
      <h3>关联记忆</h3>
      <div className="pc-detail-columns">
        {memory.related.length === 0 ? null : (
          <div>
            <p className="quiet">关联到</p>
            <ul className="related-list">
              {memory.related.map((targetId) => {
                const target = byId.get(targetId);
                return (
                  <li key={targetId} className="related-item">
                    <LinkButton onClick={() => open(targetId)}>{target?.summary ?? targetId}</LinkButton>
                    {target !== undefined && !holds(target) ? <Tag tone="outline">已停用</Tag> : null}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {backlinks.length === 0 ? null : (
          <div>
            <p className="quiet">被关联</p>
            <ul className="related-list">
              {backlinks.map((source) => {
                const sourceId = idOf(source);
                return (
                  <li key={sourceId} className="related-item">
                    <LinkButton onClick={() => open(sourceId)}>{source.summary}</LinkButton>
                    {holds(source) ? null : <Tag tone="outline">已停用</Tag>}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

/** Every kept change, newest first; an earlier one can be made the present one again. */
function History({ memory, changes, now, onClose }: Pick<WindowProps, 'memory' | 'changes' | 'now' | 'onClose'>) {
  const back = useChange((revisionId: string) => rollbackMemory(memory, revisionId), onClose);
  const kept = [...(changes.get(memory.name) ?? [])].reverse();
  return (
    <ol className="history">
      {kept.map((change) => (
        <li key={change.revisionId}>
          <span>
            {change.summary}
            <small>
              {timeWord(change.updateTime, now)} {writerWord(change.writer)}
              {CHANGE_WORDS[change.change]}
              {change.related.length === 0 ? '' : ` · 关联 ${String(change.related.length)} 条`}
            </small>
          </span>
          {change.revisionId === memory.revisionId ? (
            <small>现在这样</small>
          ) : (
            <Button size="s" disabled={back.isPending} onClick={() => back.mutate(change.revisionId)}>
              恢复成这样
            </Button>
          )}
        </li>
      ))}
    </ol>
  );
}

export function MemoryWindow({ memory, memories, changes, now, open, onClose, onEdit }: WindowProps) {
  const drawing = useMemo(() => {
    const lanes = termsOf(memory, changes, now).map((term) => ({
      name: term.wording.summary,
      runs: [runOf(term, now)],
    }));
    const from = chartStart([memory], changes, now);
    return timeline({ label: '每种说法管用的那段时间', from, to: now, laneHeight: 28, lanes });
  }, [memory, changes, now]);
  const mergedTarget = memory.mergedInto === '' ? undefined : memories.find((item) => idOf(item) === memory.mergedInto);
  const { quote, detail, cues, lastDay } = memory;
  return (
    <Detail title={memory.summary} onClose={onClose}>
      {holds(memory) ? null : <p className="pc-detail-lead">{STATE_WORDS[memory.state]}</p>}
      {memory.mergedInto === '' ? null : (
        <p className="pc-detail-lead">
          已合并到{' '}
          <LinkButton onClick={() => open(memory.mergedInto)}>{mergedTarget?.summary ?? memory.mergedInto}</LinkButton>
        </p>
      )}
      {detail === '' ? null : <p className="detail-text">{detail}</p>}
      <Chart drawing={drawing} />
      <div className="pc-detail-columns">
        <div>
          <h3>怎么来的</h3>
          <p className="pc-detail-lead">{quote === '' ? '没有留下你的原话，可能是助理推断的。' : `「${quote}」`}</p>
          <DetailRows
            items={[
              ['从哪天起', dayWord(memory.firstDay, now)],
              ['最后是谁写的', writerWord(memory.writer)],
              ['最近一次确认', timeWord(memory.confirmTime, now)],
            ]}
          />
        </div>
        <div>
          <h3>怎么用</h3>
          <DetailRows
            items={[
              ['算哪一类', `${memory.topic} · ${kindWord(memory.kind)}`],
              ['到什么时候', lastDay === '' ? '一直算数' : dayWord(lastDay, now)],
              ['每日简报', memory.newsletter ? '也看' : '不看'],
              ...(memory.mutes.length === 0 ? [] : [['不再提醒', memory.mutes.join('、')] as const]),
              ...(cues.length === 0 ? [] : [['什么时候想起它', cues.join('、')] as const]),
            ]}
          />
        </div>
      </div>
      <RelatedLinks memory={memory} memories={memories} open={open} />
      <h3>改过几回</h3>
      <History memory={memory} changes={changes} now={now} onClose={onClose} />
      <Actions memory={memory} onClose={onClose} onEdit={onEdit} />
    </Detail>
  );
}
