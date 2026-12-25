import { useQuery } from '@tanstack/react-query';
import type { MemoryDream } from '@ziyixi/proto/memory/ui/v1/dream_pb';
import type { Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import type { MemoryUse } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { Button, EmptyState, Loading, shiftDay, Tabs } from '@ziyixi/ui-kit';
import { AppSwitcher, go, useHash } from '@ziyixi/ui-shell/react';
import { useCallback, useMemo, useState } from 'react';
import { ApiError, errorMessage, listChanges, listDreams, listMemories, listUses } from './api.ts';
import { DreamHistory } from './DreamHistory.tsx';
import { MemoryForm } from './MemoryForm.tsx';
import { ALL_TOPICS, MemoryList } from './MemoryList.tsx';
import { MemoryWindow } from './MemoryWindow.tsx';
import { changesOf, DAYS_SHOWN, today } from './model.ts';
import { Overview } from './Overview.tsx';

const REFRESH_MS = 60_000;
/** The address names the open window or view: `#memories/…`, `#edit/…`, `#new`, or `#dreams`. */
const NEW = '#new';
const EDIT = '#edit/';
const MEMORY = '#memories/';
const DREAMS = '#dreams';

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
  readonly dreams: readonly MemoryDream[];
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
  return (
    <MemoryWindow
      key={hash}
      memory={named}
      memories={memories}
      changes={changes}
      now={now}
      open={open}
      onClose={close}
      onEdit={edit}
    />
  );
}

/** The page once everything is here. */
function Memories({ read, now }: { read: Read; now: number }) {
  const { memories, revisions, dreams } = read;
  const hash = useHash();
  const [topic, setTopic] = useState(ALL_TOPICS);
  const [tab, setTab] = useState<'memories' | 'dreams'>(() =>
    window.location.hash === DREAMS ? 'dreams' : 'memories',
  );
  const activeTab = hash === DREAMS ? 'dreams' : tab;
  const switchTab = useCallback(
    (next: 'memories' | 'dreams') => {
      setTab(next);
      if (next === 'dreams') go(DREAMS);
      else if (hash === DREAMS) go('');
    },
    [hash],
  );
  const changes = useMemo(() => changesOf(revisions), [revisions]);
  const pickTopic = useCallback((name: string) => {
    setTab('memories');
    setTopic(name);
    if (window.location.hash === DREAMS) go('');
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
          <div className="view-tabs">
            <Tabs
              label="记忆视图"
              value={activeTab}
              onChange={switchTab}
              options={[
                { value: 'memories', label: '全部记忆', count: memories.length },
                { value: 'dreams', label: '整理记录', count: dreams.length },
              ]}
            />
          </div>
          {activeTab === 'memories' ? (
            <>
              <Overview {...read} changes={changes} now={now} open={open} pickTopic={pickTopic} />
              <MemoryList memories={memories} now={now} topic={topic} setTopic={setTopic} open={open} add={add} />
            </>
          ) : (
            <DreamHistory dreams={dreams} now={now} open={open} />
          )}
        </>
      )}
      <OpenWindow {...read} now={now} />
    </>
  );
}

async function readAll(): Promise<{ read: Read; now: number }> {
  const now = Date.now();
  const day = today(now);
  const [memories, revisions, uses, dreams] = await Promise.all([
    listMemories(),
    listChanges(),
    listUses(shiftDay(day, -DAYS_SHOWN), shiftDay(day, 1)),
    listDreams(),
  ]);
  return { read: { memories, revisions, uses, dreams }, now };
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
