import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { create } from '@ziyixi/proto/protobuf';
import { StarterSchema } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import { KitProvider, dayOf, shiftDay } from '@ziyixi/ui-kit';
import { stubApi, type ApiAnswers, type SeenCall } from '@ziyixi/ui-kit/testing';
import type { ReactNode } from 'react';
import { expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { StartForm } from './Start.tsx';

const id = '3d07bdb2-5413-4af2-b869-b2fefe0a159b';
const name = 'flows/paper/runs/' + id;
const link = 'https://papers.example.test/research.pdf?lang=zh&section=测试#sec';
const flow = {
  name: 'flows/paper',
  title: '论文阅读',
  description: '合成流程',
  start: { title: '链接' },
  steps: [
    {
      step: 'read',
      kind: 'call',
      app: 'books',
      method: 'books.GetBook',
      title: '读取书籍',
      fields: [{ field: 'name', value: '${inputs.book}' }],
    },
    { step: 'save', kind: 'call', app: 'tasks', method: 'tasks.CreateInboxTask', title: '创建任务' },
  ],
  edges: [{ target_step: 'read' }, { source_step: 'read', target_step: 'save' }],
  definition: 'flow: paper\nsteps:\n  - id: read\n    call: books.GetBook',
};
const starter = { flow: flow.name, title: flow.title, inputs: [{ input: 'link', kind: 'link', title: '阅读链接' }] };
const run = {
  name,
  title: '合成记录',
  state: 'failed',
  origin: 'share',
  line: '没有完成',
  retryable: true,
  current_step: 'save',
  create_time: '2026-12-22T10:00:00Z',
  end_time: '2026-12-22T10:00:02Z',
  steps: [
    {
      step: 'read',
      state: 'done',
      input_json: '{"source":"<a href=bad>只是文字</a>"}',
      attempt_count: 1,
      start_time: '2026-12-22T10:00:00Z',
      end_time: '2026-12-22T10:00:01Z',
    },
    {
      step: 'save',
      state: 'failed',
      failure: 'daily_limit',
      attempt_count: 2,
      input_json: '{"title":"待阅读"}',
      output_json: '{"truncated":',
      start_time: '2026-12-22T10:00:01Z',
      end_time: '2026-12-22T10:00:02Z',
    },
  ],
};

function visit(path: string, answers: ApiAnswers = {}, page: ReactNode = <App />) {
  window.history.replaceState(null, '', path);
  const seen: SeenCall[] = [];
  vi.stubGlobal(
    'fetch',
    stubApi(
      {
        'GET /api/v1/flows': () => ({ flows: [flow] }),
        'GET /api/v1/starters': () => ({ starters: [starter] }),
        ['GET /api/v1/flows/-/runs/' + id]: () => run,
        ...answers,
      },
      seen,
    ),
  );
  const store = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  render(
    <QueryClientProvider client={store}>
      <KitProvider>{page}</KitProvider>
    </QueryClientProvider>,
  );
  return seen;
}

test('a shared address stays in the field until the owner starts, and an invalid link cannot be submitted', async () => {
  const seen = visit('/new#u=' + encodeURIComponent(link));
  const field = await screen.findByRole('textbox', { name: '阅读链接' });
  expect(field).toHaveValue(link);
  const start = screen.getByRole('button', { name: '开始' });
  expect(start).toBeEnabled();
  fireEvent.change(field, { target: { value: 'javascript:bad()' } });
  expect(start).toBeDisabled();
  expect(seen).toEqual([]);
});

test('no starter means no input or start button', async () => {
  visit('/new#u=' + encodeURIComponent(link), { 'GET /api/v1/starters': () => ({}) });
  expect(await screen.findByText('当前暂无可用流程')).toBeVisible();
  expect(screen.queryByRole('button', { name: '开始' })).toBeNull();
});

test('a transient failure reuses one request ID and follows the canonical returned run', async () => {
  const open = vi.fn();
  let asked = 0;
  const seen = visit(
    '/new',
    {
      'POST /api/v1/flows/paper/runs:start': () => (++asked === 1 ? new Response('busy', { status: 503 }) : run),
    },
    <StartForm starter={create(StarterSchema, starter)} sharedLink={link} open={open} />,
  );
  fireEvent.click(screen.getByRole('button', { name: '开始' }));
  await waitFor(() => expect(open).toHaveBeenCalledWith('/runs/' + id), { timeout: 3500 });
  expect(seen).toHaveLength(2);
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[0]?.body).toMatchObject({
    request_id: expect.stringMatching(/^[a-f0-9-]{36}$/u) as string,
    inputs: { link },
    shared: true,
  });
});

test('a flow graph links to the exact read-only file and its configured fields', async () => {
  const seen = visit('/flows/paper#source');
  expect(await screen.findByText('流程文件', { selector: '.pc-card-title' })).toBeInTheDocument();
  expect(document.querySelector('pre')?.textContent).toBe(flow.definition);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(within(screen.getByRole('group', { name: /流程图/u })).getByRole('button', { name: /读取书籍/u }));
  expect(await within(await screen.findByRole('dialog')).findByText('${inputs.book}')).toBeVisible();
  expect(seen).toEqual([]);
});

test('selects step output as plain text and retries only the canonical failed run', async () => {
  let result = run;
  const seen = visit('/runs/' + id, {
    ['GET /api/v1/flows/-/runs/' + id]: () => result,
    ['POST /api/v1/' + name + ':retry']: () => {
      result = { ...run, state: 'running', retryable: false };
      return result;
    },
  });
  expect(await screen.findByText('daily_limit')).toBeVisible();
  expect(screen.getByText('{"truncated":')).toBeVisible();
  fireEvent.click(within(screen.getByRole('group', { name: /流程图/u })).getByRole('button', { name: /读取书籍/u }));
  expect(screen.getByText(/只是文字/u)).toBeVisible();
  expect(screen.queryByRole('link', { name: '只是文字' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '从失败的步骤重试' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '从失败的步骤重试' })).toBeNull());
  expect(seen.map((change) => change.call)).toEqual(['POST /api/v1/' + name + ':retry']);
});

test('a quiet run explains the decision with no replay or unsafe hyperlink', async () => {
  visit('/runs/' + id, {
    ['GET /api/v1/flows/-/runs/' + id]: () => ({
      ...run,
      state: 'quiet',
      uri: 'javascript:bad()',
      line: '页脚变化不影响日期',
      steps: [],
    }),
  });
  expect(await screen.findByText('页脚变化不影响日期')).toBeVisible();
  expect(screen.queryByRole('button', { name: /重试/u })).toBeNull();
  expect(document.querySelector('a[href^="javascript"]')).toBeNull();
});

test('filters and forwards the page token with the same calendar day', async () => {
  const pages: string[] = [];
  visit('/#runs?day=2026-12-20', {
    'GET /api/v1/flows/-/runs': (url) => {
      const filter = url.searchParams.get('filter') ?? '';
      if (!filter.includes('state = FAILED')) return {};
      pages.push(filter);
      return url.searchParams.get('page_token') === 'next'
        ? { runs: [{ ...run, name: name + 'b', title: '上一页记录' }] }
        : { runs: [run], next_page_token: 'next' };
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: '没跑完' }));
  fireEvent.click(await screen.findByRole('button', { name: '再看 20 次' }));
  expect(await screen.findByText('上一页记录')).toBeVisible();
  expect(pages).toHaveLength(2);
  expect(pages[0]).toBe(pages[1]);
  expect(pages[0]).toContain('create_time >= ');
});

test('the overview takes totals from the daily summary and hides unavailable starters', async () => {
  const local = dayOf(new Date());
  visit('/', {
    'GET /api/v1/starters': () => ({}),
    'GET /api/v1/flows/-/runs:summarize': () => ({
      days: [
        { day: local, done_count: 9, quiet_count: 3, failed_count: 1 },
        { day: shiftDay(local, -9), done_count: 3 },
      ],
    }),
  });
  expect(await screen.findByText('16 次')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '7 天' }));
  expect(await screen.findByText('13 次')).toBeVisible();
  expect(screen.getByRole('link', { name: flow.title })).toHaveAttribute('href', '/flows/paper');
  expect(screen.queryByRole('link', { name: '丢个链接试试' })).toBeNull();
});

test('an active run displays the wake time, uses the owner result URL and offers no retry', async () => {
  const url = 'https://books.' + window.location.hostname + '/read/demo';
  visit('/runs/' + id, {
    ['GET /api/v1/flows/-/runs/' + id]: () => ({
      ...run,
      state: 'running',
      end_time: undefined,
      next_time: '2026-12-22T10:10:00Z',
      uri: url,
      steps: [],
    }),
  });
  expect(await screen.findByText('下次尝试')).toBeVisible();
  expect(screen.getByRole('link', { name: '打开书架' })).toHaveAttribute('href', url);
  expect(screen.queryByRole('button', { name: /重试/u })).toBeNull();
});

test('the directory includes real listing triggers with their interval and read-only source', async () => {
  const watching = {
    ...flow,
    name: 'flows/changes',
    title: '合成监视',
    start: { app: 'watch', method: 'watch.ListChanges', title: '发现变化', interval_minutes: 5 },
  };
  visit('/#nodes?step=watch.ListChanges', { 'GET /api/v1/flows': () => ({ flows: [watching] }) });
  expect(await screen.findByText('watch.ListChanges')).toBeVisible();
  expect(screen.getByText(/每 5 分钟检查一次/u)).toBeVisible();
  expect(screen.getByRole('link', { name: '查看流程文件' })).toHaveAttribute('href', '/flows/changes#source');
});

test('a share selects a link starter and never selects another flow when the link is too long', async () => {
  const shared = 'https://papers.example.test/' + 'a'.repeat(2000);
  const seen = visit('/new#u=' + encodeURIComponent(shared), {
    'GET /api/v1/starters': () => ({
      starters: [
        { flow: 'flows/forms', title: '合成表格', inputs: [{ input: 'text', title: '内容', kind: 'text' }] },
        starter,
      ],
    }),
  });
  expect(await screen.findByRole('textbox', { name: '阅读链接' })).toHaveValue(shared);
  expect(screen.getByRole('button', { name: '开始' })).toBeDisabled();
  expect(screen.queryByRole('textbox', { name: '内容' })).toBeNull();
  expect(seen).toHaveLength(0);
});

test('keeps the server’s field-specific explanation without retrying a refused input', async () => {
  const message = '这个链接不是公开的 PDF。';
  const seen = visit('/new#u=' + encodeURIComponent(link), {
    'POST /api/v1/flows/paper/runs:start': () =>
      Response.json(
        {
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: 'bad field',
            details: [
              { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', domain: 'flows.test', reason: 'INVALID_INPUT' },
              { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'zh-CN', message },
            ],
          },
        },
        { status: 400 },
      ),
  });
  fireEvent.click(await screen.findByRole('button', { name: '开始' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(seen).toHaveLength(1);
});
