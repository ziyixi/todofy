import { useQuery } from '@tanstack/react-query';
import { AppSwitcher, useHash } from '@ziyixi/ui-shell/react';
import { EmptyState } from '@ziyixi/ui-kit';
import { flowsQuery } from './api.ts';
import { Home } from './Home.tsx';
import { FlowView, Nodes } from './Flow.tsx';
import { History } from './History.tsx';
import { RunView } from './Run.tsx';
import { NewRun } from './Start.tsx';
import { Pending } from './parts.tsx';

const tabs = [
  ['/', '流程'],
  ['/#runs', '运行'],
  ['/#nodes', '节点'],
] as const;
function route(path: string, hash: string) {
  if (path.startsWith('/runs/') || (path === '/' && hash.startsWith('#runs'))) return '/#runs';
  return path === '/' && hash.startsWith('#nodes') ? '/#nodes' : '/';
}

function Content({ path, hash }: { path: string; hash: string }) {
  const { data, error } = useQuery({ ...flowsQuery, enabled: path !== '/new' });
  if (path === '/new') return <NewRun hash={hash} />;
  if (!data) return <Pending error={error} />;
  if (path === '/') {
    if (hash.startsWith('#nodes')) return <Nodes flows={data} hash={hash} />;
    if (hash.startsWith('#runs')) return <History flows={data} hash={hash} />;
    return (
      <>
        <h1 className="pc-visually-hidden">自动化</h1>
        <Home flows={data} />
      </>
    );
  }
  const id = /^\/runs\/([A-Za-z0-9_-]+)$/u.exec(path)?.[1];
  if (id) return <RunView id={id} flows={data} />;
  const flow = data.find((item) => '/' + item.name === path);
  if (flow) return <FlowView flow={flow} hash={hash} />;
  return (
    <EmptyState title="找不到这个页面">
      <a href="/">返回流程</a>
    </EmptyState>
  );
}

export function App() {
  const path = window.location.pathname;
  const hash = useHash();
  const current = route(path, hash);
  return (
    <>
      <header className="pc-appbar">
        <div className="pc-appbar-inner">
          <AppSwitcher app="flows" />
          <nav className="pc-tabs" aria-label="页面">
            {tabs.map(([href, title]) => (
              <a key={href} className="pc-tab" href={href} aria-current={current === href ? 'page' : undefined}>
                {title}
              </a>
            ))}
          </nav>
        </div>
      </header>
      <main className="flow-page">
        <Content path={path} hash={hash} />
      </main>
    </>
  );
}
