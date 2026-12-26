/** Invented memories behind a stubbed fetch, so that the page reads them through its real client. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { KitProvider } from '@ziyixi/ui-kit';
import { stubApi, type ApiAnswers, type SeenCall } from '@ziyixi/ui-kit/testing';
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
export const DREAM = {
  name: 'memoryDreams/11111111-1111-4111-8111-111111111111',
  writer: 'claude',
  create_time: '2026-12-21T05:00:00Z',
  summary: '每周例行整理',
  rolled_back: false,
  changes: [
    {
      seq: 1,
      merge_group: 0,
      memory_id: 'meetings-after-ten',
      kind: 'enriched',
      reason: '补充会议检索词',
      before_revision_id: '1',
      after_revision_id: '2',
      before_summary: '早上十点以前不开会',
      after_summary: '早上十点以前不开会',
      before_related: [],
      after_related: ['trip'],
      before_state: 'active',
      after_state: 'active',
      rolled_back: false,
    },
    {
      seq: 2,
      merge_group: 0,
      memory_id: 'lamp',
      kind: 'retired_expired',
      reason: '已过截止日',
      before_revision_id: '1',
      after_revision_id: '2',
      before_summary: '灯不用修了',
      after_summary: '灯不用修了',
      before_related: [],
      after_related: [],
      before_state: 'expired',
      after_state: 'retired',
      rolled_back: false,
    },
  ],
};

/** Answers the page's calls and records those that change something. */
export function serve(more: ApiAnswers = {}): SeenCall[] {
  const answers: ApiAnswers = {
    'GET /api/v1/memories': () => ({ memories: [LAMP, MEETINGS, TRIP] }),
    'GET /api/v1/memories/-:listRevisions': () => ({ memories: [TRIP, LAMP, MEETINGS, EARLIER] }),
    'GET /api/v1/memories:queryMemoryUse': () => ({
      uses: [
        { day: '2026-12-22', reader: 'chatgpt', list_count: 3, search_count: 2, save_count: 1 },
        { day: '2026-12-22', reader: 'owner', list_count: 9 },
      ],
    }),
    'GET /api/v1/memoryDreams': () => ({ memory_dreams: [DREAM] }),
    'POST /api/v1/memories:saveMemory': () => ({ outcome: 'changed', memory: MEETINGS }),
    ...more,
  };
  const seen: SeenCall[] = [];
  vi.stubGlobal('fetch', stubApi(answers, seen));
  return seen;
}

/** The page at `hash`, on the day of the invented memories. */
export function show(hash = '') {
  vi.useFakeTimers({ now: new Date(NOW), toFake: ['Date'] });
  window.location.hash = hash;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = render(
    <QueryClientProvider client={client}>
      <KitProvider>
        <App />
      </KitProvider>
    </QueryClientProvider>,
  );
  return { ...page, refresh: () => client.refetchQueries({ queryKey: ['memories'] }) };
}
