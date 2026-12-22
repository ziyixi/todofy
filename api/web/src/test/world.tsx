/** Invented apps and programs behind a stubbed fetch, so that the page reads them through its real client. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { KitProvider } from '@ziyixi/ui-kit';
import { vi } from 'vitest';
import { App } from '../App.tsx';

const method = (app: string, name: string, effect: string, verb = 'GET', explanation = '') => ({
  method: `${app}/invented.ui.v1.Service.${name}`,
  effect,
  verb,
  explanation,
});

export const DIRECTORY = {
  name: 'directory',
  apps: [
    {
      app: 'letters',
      title: '信箱',
      personal: true,
      methods: [
        method('letters', 'ListLetters', 'read'),
        method('letters', 'DeleteLetter', 'delete', 'DELETE', '永久删除一封信'),
        method('letters', 'AddAddress', 'page_only', 'POST'),
      ],
    },
    {
      app: 'links',
      title: '短链接',
      methods: [method('links', 'ListLinks', 'read'), method('links', 'CreateLink', 'change', 'POST')],
    },
  ],
};

export const HELPER = {
  name: 'programs/one',
  title: '写代码的助手',
  grant: { read_apps: ['links'] },
  last_call_time: '2026-12-22T17:46:00Z',
};

export const CALL = {
  name: 'calls/2',
  create_time: '2026-12-22T17:46:00Z',
  program: HELPER.name,
  method: 'links/invented.ui.v1.Service.ListLinks',
  http_status: 200,
  duration_ms: 84,
};

interface Seen {
  readonly call: string;
  readonly body: unknown;
}

/** What each `VERB path` answers: a JSON body, or a whole Response. */
export type Answers = Readonly<Record<string, (url: URL, body: unknown) => unknown>>;

/** Answers the page's calls and records those that change something. */
export function serve(more: Answers = {}): Seen[] {
  const answers: Answers = {
    'GET /api/v1/directory': () => DIRECTORY,
    'GET /api/v1/programs': () => ({ programs: [HELPER] }),
    'GET /api/v1/calls': () => ({ calls: [CALL] }),
    'PATCH /api/v1/programs/one': () => HELPER,
    ...more,
  };
  const seen: Seen[] = [];
  vi.stubGlobal('fetch', (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'https://api.example.test');
    const call = `${init.method ?? 'GET'} ${url.pathname}`;
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    if (!call.startsWith('GET')) seen.push({ call: `${call}${url.search}`, body });
    const answer = answers[call]?.(url, body);
    return Promise.resolve(answer instanceof Response ? answer : Response.json(answer ?? {}));
  });
  return seen;
}

export function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <KitProvider>
        <App />
      </KitProvider>
    </QueryClientProvider>,
  );
}
