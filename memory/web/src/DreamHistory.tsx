/** Weekly Memory Dream consolidation log with full & single-item rollback and owner-edit conflict protection. */
import type { DreamChange, MemoryDream } from '@ziyixi/proto/memory/ui/v1/dream_pb';
import type { RollbackMemoryDreamResponse } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { Button, Card, Dialog, EmptyState, LinkButton, Tag, useKit } from '@ziyixi/ui-kit';
import { useState } from 'react';
import { rollbackDream } from './api.ts';
import { useChange } from './change.ts';
import { timeWord } from './format.ts';
import { conflictReasonWord, dreamChangeKindWord, writerWord } from './model.ts';

interface DreamHistoryProps {
  readonly dreams: readonly MemoryDream[];
  readonly now: number;
  readonly open: (id: string) => void;
}

function linkDiff(before: readonly string[], after: readonly string[]): string {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const added = after.filter((id) => !beforeSet.has(id)).map((id) => `+${id}`);
  const removed = before.filter((id) => !afterSet.has(id)).map((id) => `-${id}`);
  return [...added, ...removed].join(' ');
}

function ConflictDialog({
  result,
  open,
  onClose,
}: {
  readonly result: RollbackMemoryDreamResponse;
  readonly open: (id: string) => void;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open
      title="部分条目未被覆盖"
      onClose={onClose}
      footer={
        <Button kind="primary" onClick={onClose}>
          知道了
        </Button>
      }
    >
      <div className="dream-conflicts">
        <p className="quiet">以下条目在自动整理后被改过或删掉了，已保留现在的版本，不会覆盖：</p>
        <ul className="dream-conflict-list">
          {result.conflicts.map((item) => (
            <li key={item.memoryId}>
              <div className="dream-change-head">
                {item.currentEtag === '' ? (
                  <strong>{item.memoryId}</strong>
                ) : (
                  <LinkButton
                    onClick={() => {
                      onClose();
                      open(item.memoryId);
                    }}
                  >
                    {item.currentSummary || item.memoryId}
                  </LinkButton>
                )}
                <Tag tone="warn">{conflictReasonWord(item.reason)}</Tag>
              </div>
              <small className="quiet">
                {item.currentWriter === ''
                  ? `原版本 ${item.dreamAfterEtag}`
                  : `由 ${writerWord(item.currentWriter)} 改为 ${item.currentEtag}（整理后版本 ${item.dreamAfterEtag}）`}
              </small>
            </li>
          ))}
        </ul>
        {result.rolledBackMemoryIds.length === 0 ? null : (
          <p className="quiet">其余 {result.rolledBackMemoryIds.length} 条未改动项已撤销恢复。</p>
        )}
        {result.warnings.length === 0 ? null : <p className="quiet">提示：{result.warnings.join('；')}</p>}
      </div>
    </Dialog>
  );
}

function ChangeItem({
  change,
  pending,
  open,
  onUndo,
}: {
  readonly change: DreamChange;
  readonly pending: boolean;
  readonly open: (id: string) => void;
  readonly onUndo: () => void;
}) {
  const diff = linkDiff(change.beforeRelated, change.afterRelated);
  const summaryChanged = change.beforeSummary !== change.afterSummary;
  return (
    <li className="dream-change">
      <div className="dream-change-main">
        <div className="dream-change-head">
          <LinkButton onClick={() => open(change.memoryId)}>
            {change.afterSummary || change.beforeSummary || change.memoryId}
          </LinkButton>
          <Tag tone="outline">{dreamChangeKindWord(change.kind)}</Tag>
          {change.rolledBack ? <Tag tone="outline">已撤销</Tag> : null}
        </div>
        <small className="quiet">
          {change.reason}
          {summaryChanged ? ` · 原摘要：${change.beforeSummary}` : ''}
          {diff === '' ? '' : ` · 关联 ${diff}`}
        </small>
      </div>
      {change.rolledBack ? null : (
        <Button size="s" disabled={pending} onClick={onUndo}>
          撤销这一条
        </Button>
      )}
    </li>
  );
}

function DreamCard({
  dream,
  now,
  defaultOpen,
  pending,
  open,
  onUndo,
}: {
  readonly dream: MemoryDream;
  readonly now: number;
  readonly defaultOpen: boolean;
  readonly pending: boolean;
  readonly open: (id: string) => void;
  readonly onUndo: (dream: MemoryDream, change?: DreamChange) => void;
}) {
  const [expanded, setExpanded] = useState(defaultOpen);
  const activeCount = dream.changes.filter((item) => !item.rolledBack).length;
  return (
    <Card stack>
      <div className="dream-head">
        <div>
          <div className="dream-change-head">
            <h3 className="dream-title">{dream.summary || '每周记忆整理'}</h3>
            <Tag tone={dream.rolledBack ? 'outline' : 'ok'}>
              {dream.rolledBack ? '已全部撤销' : `生效 ${String(activeCount)} / ${String(dream.changes.length)}`}
            </Tag>
          </div>
          <p className="quiet">
            {timeWord(dream.createTime, now)} · {writerWord(dream.writer)}
          </p>
        </div>
        <div className="dream-actions">
          <Button size="s" kind="quiet" onClick={() => setExpanded((was) => !was)}>
            {expanded ? '收起明细' : `查看明细 (${String(dream.changes.length)})`}
          </Button>
          {dream.rolledBack ? null : (
            <Button size="s" disabled={pending} onClick={() => onUndo(dream)}>
              整次撤销
            </Button>
          )}
        </div>
      </div>
      {expanded ? (
        <ol className="dream-changes">
          {dream.changes.map((change) => (
            <ChangeItem
              key={change.seq}
              change={change}
              pending={pending}
              open={open}
              onUndo={() => onUndo(dream, change)}
            />
          ))}
        </ol>
      ) : null}
    </Card>
  );
}

export function DreamHistory({ dreams, now, open }: DreamHistoryProps) {
  const { confirm, toast } = useKit();
  const [conflictResult, setConflictResult] = useState<RollbackMemoryDreamResponse | null>(null);

  const undo = useChange(
    ({ name, memoryId }: { readonly name: string; readonly memoryId: string }) => rollbackDream(name, memoryId),
    (result) => {
      if (result.conflicts.length > 0) {
        setConflictResult(result);
        return;
      }
      const note = result.warnings.length > 0 ? `（${result.warnings.join('；')}）` : '';
      toast({
        message:
          result.rolledBackMemoryIds.length === 0
            ? '这些变更此前已经撤销过了'
            : `已撤销 ${String(result.rolledBackMemoryIds.length)} 条改动${note}`,
      });
    },
  );

  const askUndo = async (dream: MemoryDream, change?: DreamChange) => {
    const title = change === undefined ? '撤销这一次整理的全部改动？' : '撤销这一条整理改动？';
    const body =
      change === undefined
        ? '会同时还原内容与关联关系。如果整理后你自己改过其中某条，会跳过并提示你，绝不覆盖。'
        : change.mergeGroup > 0
          ? '这条属于同一组同义合并，撤销时会一并还原来源、目标及自动重指的关联；整理后改过的条目不会覆盖。'
          : '会恢复这条记忆在本次整理前的内容和关联；如果整理后你自己改过，会跳过并提示你。';
    if (await confirm({ title, body, confirmLabel: '确认撤销' })) {
      undo.mutate({ name: dream.name, memoryId: change?.memoryId ?? '' });
    }
  };

  return (
    <section className="dreams" aria-labelledby="dreams-title">
      <h2 id="dreams-title" className="pc-visually-hidden">
        整理记录
      </h2>
      {dreams.length === 0 ? (
        <EmptyState title="还没有整理记录" hint="每周自动整理改动过的记忆会列在这里，随时可以整次或单条撤销。" />
      ) : (
        <div className="dream-list">
          {dreams.map((dream, index) => (
            <DreamCard
              key={dream.name}
              dream={dream}
              now={now}
              defaultOpen={index === 0}
              pending={undo.isPending}
              open={open}
              onUndo={(run, ch) => void askUndo(run, ch)}
            />
          ))}
        </div>
      )}
      {conflictResult === null ? null : (
        <ConflictDialog result={conflictResult} open={open} onClose={() => setConflictResult(null)} />
      )}
    </section>
  );
}
