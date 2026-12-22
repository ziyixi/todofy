/** Invented memories behind a stubbed fetch, so that the page reads them through its real client. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { KitProvider } from '@ziyixi/ui-kit';
import { vi } from 'vitest';
import { App } from '../App.tsx';

const NOW = '2026-12-22T18:00:00Z';

export const MEETINGS = {
  name: 'memories/meetings-after-ten',
  summary: '早上十点以前不开会',
  topic: '日程',
  kind: 'preference',
  cues: ['会议', 'meeting'],
  quote: '十点以前别给我约会',
  first_day: '2026-12-18',
  state: 'active',
  writer: 'chatgpt',
  change: 'edited',
  create_time: '2026-12-02T18:00:00Z',
  update_time: '2026-12-18T18:00:00Z',
  confirm_time: '2026-12-21T18:00:00Z',
  revision_id: '2',
  etag: 'r2',
};
/** What it said before. */
export const EARLIER = {
  ...MEETINGS,
  summary: '早上九点以前不开会',
  first_day: '2026-12-02',
  change: 'added',
  update_time: '2026-12-02T18:00:00Z',
  revision_id: '1',
  etag: 'r1',
};
export const TRIP = {
  ...MEETINGS,
  name: 'memories/trip',
  summary: '一月去山里住三天',
  topic: '出行',
  kind: 'ongoing',
  cues: [],
  quote: '',
  last_day: '2026-12-31',
  first_day: '2026-12-20',
  change: 'added',
  update_time: NOW,
  revision_id: '1',
  etag: 'r1',
};
export const LAMP = { ...TRIP, name: 'memories/lamp', summary: '灯不用修了', last_day: '', state: 'retired' };

interface Seen {
  readonly call: string;
  readonly body: unknown;
}

/** What each `VERB path` answers: a JSON body, or a whole Response. */
export type Answers = Readonly<Record<string, () => unknown>>;

/** Answers the page's calls and records those that change something. */
export function serve(more: Answers = {}): Seen[] {
  const answers: Answers = {
    'GET /api/v1/memories': () => ({ memories: [LAMP, MEETINGS, TRIP] }),
    'GET /api/v1/memories/-:listRevisions': () => ({ memories: [TRIP, LAMP, MEETINGS, EARLIER] }),
    'GET /api/v1/memories:queryMemoryUse': () => ({
      uses: [
        { day: '2026-12-22', reader: 'chatgpt', list_count: 3, search_count: 2, save_count: 1 },
        { day: '2026-12-22', reader: 'owner', list_count: 9 },
      ],
    }),
    'POST /api/v1/memories:saveMemory': () => ({ outcome: 'changed', memory: MEETINGS }),
    ...more,
  };
  const seen: Seen[] = [];
  vi.stubGlobal('fetch', (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'https://memory.example.test');
    const call = `${init.method ?? 'GET'} ${url.pathname}`;
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    if (!call.startsWith('GET')) seen.push({ call: `${call}${url.search}`, body });
    const answer = answers[call]?.();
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
