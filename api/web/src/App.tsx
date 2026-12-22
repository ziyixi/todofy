import { useQuery } from '@tanstack/react-query';
import type { Directory, Program } from '@ziyixi/proto/api/ui/v1/program_pb';
import { Button, EmptyState, Loading, Tag } from '@ziyixi/ui-kit';
import { AppSwitcher } from '@ziyixi/ui-shell/react';
import { useState, useSyncExternalStore } from 'react';
import { ApiError, errorMessage, getDirectory, listPrograms } from './api.ts';
import { Calls } from './Calls.tsx';
import { when } from './format.ts';
import { grantLines, NOTHING } from './grants.ts';
import { KeyDialog } from './KeyDialog.tsx';
import { ProgramDialog } from './ProgramDialog.tsx';

const REFRESH_MS = 60_000;
const NEW = '#new';

/** The address names the open window: a program's (`#programs/…`), the new one's (`#new`), or none. */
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

function Failure({ error }: { error: Error }) {
  const expired = error instanceof ApiError && error.reason === 'UNAUTHORIZED';
  return (
    <EmptyState
      title={expired ? '登录已过期' : '读不到程序'}
      hint={expired ? '刷新页面，重新登录。' : errorMessage(error)}
    />
  );
}

function ProgramRow({ program, directory, open }: { program: Program; directory: Directory; open: () => void }) {
  const lines = grantLines(program.grant ?? NOTHING, directory);
  const last = when(program.lastCallTime, new Date());
  return (
    <li>
      <button type="button" className="program" onClick={open}>
        <span className="program-title">
          {program.title} {program.stopped ? <Tag tone="warn">已停用</Tag> : null}
        </span>
        <span className="program-last">{last === '' ? '还没用过' : `上次调用 ${last}`}</span>
        <span className="program-grant">{lines.length === 0 ? '还不能做任何事' : lines.join('；')}</span>
      </button>
    </li>
  );
}

/** The page once both answers are here. */
function Programs({ programs, directory }: { programs: readonly Program[]; directory: Directory }) {
  const hash = useHash();
  const chosen = hash === NEW ? null : programs.find(({ name }) => hash === `#${name}`);
  const [keyed, setKeyed] = useState<Program | null>(null);
  const close = () => go('');
  const start = (
    <Button kind="primary" onClick={() => go(NEW)}>
      新建程序
    </Button>
  );
  return (
    <>
      {programs.length === 0 ? (
        <EmptyState
          title="还没有程序"
          hint="网页上能做的，程序也能做。给它一把钥匙，说好它能看什么、能改什么；随时可以停用。"
        >
          {start}
        </EmptyState>
      ) : (
        <>
          <div className="section-head">
            <h2>有钥匙的程序</h2>
            {start}
          </div>
          <ul className="programs">
            {programs.map((program) => (
              <ProgramRow key={program.name} program={program} directory={directory} open={() => go(program.name)} />
            ))}
          </ul>
          <Calls programs={programs} directory={directory} />
        </>
      )}
      {chosen === undefined ? null : (
        <ProgramDialog
          key={hash}
          directory={directory}
          program={chosen}
          onClose={close}
          onKey={(program) => {
            close();
            setKeyed(program);
          }}
        />
      )}
      {keyed === null ? null : <KeyDialog program={keyed} onClose={() => setKeyed(null)} />}
    </>
  );
}

export function App() {
  const programs = useQuery({ queryKey: ['programs'], queryFn: listPrograms, refetchInterval: REFRESH_MS });
  const directory = useQuery({ queryKey: ['directory'], queryFn: getDirectory, staleTime: Infinity });
  const error = programs.error ?? directory.error;
  const ready = programs.data !== undefined && directory.data !== undefined;
  return (
    <>
      <header className="pc-appbar">
        <div className="pc-appbar-inner">
          <AppSwitcher app="api" />
        </div>
      </header>
      <main className="page">
        <h1 className="pc-visually-hidden">程序入口</h1>
        {ready ? <Programs programs={programs.data} directory={directory.data} /> : null}
        {!ready && error === null ? <Loading text="正在读" /> : null}
        {!ready && error !== null ? <Failure error={error} /> : null}
      </main>
    </>
  );
}
