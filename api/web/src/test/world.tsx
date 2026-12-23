/** Invented apps and programs behind a stubbed fetch, so that the page reads them through its real client. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { KitProvider } from '@ziyixi/ui-kit';
import { stubApi, type ApiAnswers, type SeenCall } from '@ziyixi/ui-kit/testing';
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

/** Answers the page's calls and records those that change something. */
export function serve(more: ApiAnswers = {}): SeenCall[] {
  const answers: ApiAnswers = {
    'GET /api/v1/directory': () => DIRECTORY,
    'GET /api/v1/programs': () => ({ programs: [HELPER] }),
    'GET /api/v1/calls': () => ({ calls: [CALL] }),
    'PATCH /api/v1/programs/one': () => HELPER,
    ...more,
  };
  const seen: SeenCall[] = [];
  vi.stubGlobal('fetch', stubApi(answers, seen));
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
