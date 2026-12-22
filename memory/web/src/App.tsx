import { useQuery } from '@tanstack/react-query';
import type { Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import type { MemoryUse } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { Button, EmptyState, Loading, shiftDay } from '@ziyixi/ui-kit';
import { AppSwitcher } from '@ziyixi/ui-shell/react';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { ApiError, errorMessage, listChanges, listMemories, listUses } from './api.ts';
import { MemoryForm } from './MemoryForm.tsx';
import { ALL_TOPICS, MemoryList } from './MemoryList.tsx';
import { MemoryWindow } from './MemoryWindow.tsx';
import { changesOf, DAYS_SHOWN, today } from './model.ts';
import { Overview } from './Overview.tsx';

const REFRESH_MS = 60_000;
const NEW = '#new';
const EDIT = '#edit/';
const MEMORY = '#memories/';

/** The address names the open window: a memory's (`#memories/…`), its form's (`#edit/…`), a new one's (`#new`). */
function useHash(): string {
  return useSyncExternalStore(
    (changed) => {
      window.addEventListener('hashchange', changed);
      return () => window.removeEventListener('hashchange', changed);
    },
    () => window.location.hash,
  );
}

const go = (hash: string): void => {
  window.location.hash = hash;
};
const close = () => go('');
const add = () => go(NEW);
const open = (id: string) => go(`${MEMORY}${id}`);

function Failure({ error }: { error: Error }) {
  const expired = error instanceof ApiError && error.reason === 'UNAUTHORIZED';
  return (
    <EmptyState
      title={expired ? '登录已过期' : '读不到记忆'}
      hint={expired ? '刷新页面，重新登录。' : errorMessage(error)}
    />
  );
}

interface Read {
  readonly memories: readonly Memory[];
  readonly revisions: readonly Memory[];
  readonly uses: readonly MemoryUse[];
}

/** The window the address names. */
function OpenWindow({ memories, revisions, now }: Read & { now: number }) {
  const hash = useHash();
  const changes = useMemo(() => changesOf(revisions), [revisions]);
  const named = memories.find(({ name }) => hash === `#${name}` || hash === `${EDIT}${name.slice(MEMORY.length - 1)}`);
  if (hash === NEW || (named !== undefined && hash.startsWith(EDIT)))
    return <MemoryForm key={hash} memory={named ?? null} memories={memories} now={now} onClose={close} />;
  if (named === undefined) return null;
  const edit = () => go(`${EDIT}${named.name.slice(MEMORY.length - 1)}`);
  return <MemoryWindow key={hash} memory={named} changes={changes} now={now} onClose={close} onEdit={edit} />;
}

/** The page once everything is here. */
function Memories({ read, now }: { read: Read; now: number }) {
  const { memories, revisions } = read;
  const [topic, setTopic] = useState(ALL_TOPICS);
  const changes = useMemo(() => changesOf(revisions), [revisions]);
  const pickTopic = useCallback((name: string) => {
    setTopic(name);
    document.getElementById('memories-title')?.scrollIntoView({ behavior: 'smooth' });
  }, []);
  return (
    <>
      {memories.length === 0 ? (
        <EmptyState title="还没有记忆" hint="你跟助理说的长期有用的事会记在这里；也可以自己写。">
          <Button kind="primary" onClick={add}>
            记一条
          </Button>
        </EmptyState>
      ) : (
        <>
          <Overview {...read} changes={changes} now={now} open={open} pickTopic={pickTopic} />
          <MemoryList memories={memories} now={now} topic={topic} setTopic={setTopic} open={open} add={add} />
        </>
      )}
      <OpenWindow {...read} now={now} />
    </>
  );
}

async function readAll(): Promise<{ read: Read; now: number }> {
  const now = Date.now();
  const day = today(now);
  const [memories, revisions, uses] = await Promise.all([
    listMemories(),
    listChanges(),
    listUses(shiftDay(day, -DAYS_SHOWN), shiftDay(day, 1)),
  ]);
  return { read: { memories, revisions, uses }, now };
}

export function App() {
  const { data, error } = useQuery({ queryKey: ['memories'], queryFn: readAll, refetchInterval: REFRESH_MS });
  return (
    <>
      <header className="pc-appbar">
        <div className="pc-appbar-inner">
          <AppSwitcher app="memory" />
        </div>
      </header>
      <main className="page">
        <h1 className="pc-visually-hidden">记忆</h1>
        {data === undefined ? null : <Memories read={data.read} now={data.now} />}
        {data === undefined && error === null ? <Loading text="正在读" /> : null}
        {data === undefined && error !== null ? <Failure error={error} /> : null}
      </main>
    </>
  );
}
