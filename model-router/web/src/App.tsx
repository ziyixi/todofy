import { RefreshCw } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { SuiteBar } from '@ziyixi/ui-shell/react';
import { api as defaultApi, type RouterApi } from './api';
import { Overview } from './Overview';
import { Playground, type PlaygroundDraft } from './Playground';
import { Requests } from './RequestsPage';
import { readChoice, requestsAddress, type Choice } from './requests';
import { Failure, Loading } from './components';
import { closeWindow } from './window-history';
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './style.css';

function currentRoute() {
  const [path = '', query = ''] = window.location.hash.replace(/^#\/?/, '').split('?');
  if (path === 'playground') return { tab: 'playground' as const };
  if (path === 'requests') return { tab: 'requests' as const, query };
  if (path.startsWith('requests/')) return { tab: 'requests' as const, name: path, query };
  return { tab: 'overview' as const };
}

/** The address says what the page shows, without an entry of the history for it. */
function keepAddress(address: string) {
  window.history.replaceState(window.history.state, '', address);
}

export function App({ api = defaultApi }: { api?: RouterApi }) {
  const [route, setRoute] = useState(currentRoute);
  const [choice, setChoice] = useState(() => readChoice(route.query ?? ''));
  // From its first visit on, the playground stays on the page and is only hidden, so what was typed and the last answer
  // are still there after a look at another tab.
  const [playgroundOpened, setPlaygroundOpened] = useState(route.tab === 'playground');
  const [draft, setDraft] = useState<{ key: number; value: PlaygroundDraft }>({ key: 0, value: {} });
  const client = useQueryClient();
  const models = useQuery({ queryKey: ['router-models'], queryFn: () => api.listModels() });
  const follow = useEffectEvent(() => {
    const next = currentRoute();
    setRoute(next);
    if (next.tab === 'playground') setPlaygroundOpened(true);
    if (next.tab !== 'requests') return;
    // A link that chooses nothing, such as the app bar's, comes back to what was chosen last.
    if (next.query) setChoice(readChoice(next.query));
    else keepAddress(requestsAddress(choice, next.name));
  });
  useEffect(() => {
    const update = () => follow();
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);

  const choose = useCallback((next: Choice) => {
    setChoice(next);
    keepAddress(requestsAddress(next));
  }, []);
  function copyToPlayground(value: PlaygroundDraft) {
    setDraft((current) => ({ key: current.key + 1, value }));
    window.location.hash = '#/playground';
  }
  function refresh() {
    void client.invalidateQueries({ queryKey: ['router-models'] });
    void client.invalidateQueries({ queryKey: ['router-usage'] });
    void client.invalidateQueries({ queryKey: ['router-requests'] });
    if (route.name) void client.invalidateQueries({ queryKey: ['router-request', route.name] });
  }

  return (
    <div className="app-shell">
      <a
        href="#main"
        className="skip-link"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        跳到主要内容
      </a>
      <SuiteBar app="model-router" route={`/#/${route.tab}`}>
        <button className="icon-button" aria-label="刷新数据" title="刷新数据" onClick={refresh}>
          <RefreshCw size={17} />
        </button>
      </SuiteBar>
      <main id="main" tabIndex={-1}>
        {models.isPending && <Loading>正在读取模型目录…</Loading>}
        {models.error && <Failure error={models.error} retry={() => void models.refetch()} />}
        {route.tab === 'overview' && <Overview api={api} models={models.data ?? []} />}
        {route.tab === 'requests' && (
          <Requests
            api={api}
            models={models.data ?? []}
            choice={choice}
            onChoose={choose}
            selectedName={route.name}
            onClose={() => closeWindow(requestsAddress(choice))}
            onCopy={copyToPlayground}
          />
        )}
        {playgroundOpened && (
          <div hidden={route.tab !== 'playground'}>
            <div className="page-heading">
              <div>
                <p className="eyebrow">PLAYGROUND</p>
                <h1>试运行模型</h1>
                <p className="muted">通过同一接口发起一次推理，查看完整结果。</p>
              </div>
              <span className="retention-note">不会执行应用业务操作</span>
            </div>
            <Playground
              key={draft.key}
              api={api}
              models={models.data ?? []}
              initial={draft.value}
              onGenerated={() => {
                void client.invalidateQueries({ queryKey: ['router-requests'] });
                void client.invalidateQueries({ queryKey: ['router-usage'] });
              }}
            />
          </div>
        )}
      </main>
      <footer className="app-footer">
        输入与输出保留 7 天，请求元数据保留 90 天。
        <span>API 费用与订阅 API 等价费用均为估算，不代表账单。</span>
      </footer>
    </div>
  );
}
