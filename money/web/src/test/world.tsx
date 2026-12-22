/** The invented ledger (sample.ts) behind a stubbed fetch, so that the page reads it through its real client. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { BackupStatus_State, BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { LedgerSchema } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import {
  QueryNetWorthResponseSchema,
  SearchTransactionsResponseSchema,
} from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromDate } from '@ziyixi/proto/protobuf/wkt';
import { toWire } from '@ziyixi/proto/wire-json';
import { KitProvider } from '@ziyixi/ui-kit';
import { vi } from 'vitest';
import { App } from '../App.tsx';
import { FIRST, LAST, SAMPLE_ROWS, SAMPLE_WORTH } from './sample.ts';

export const NOW = new Date('2026-12-21T18:00:00Z');

const at = (time: string) => timestampFromDate(new Date(time));

export function ledgerAnswer(more: MessageInitShape<typeof LedgerSchema> = {}) {
  return toWire(
    LedgerSchema,
    create(LedgerSchema, {
      name: 'ledger',
      startDay: FIRST,
      endDay: LAST,
      transactionCount: SAMPLE_ROWS.length,
      feedTime: at('2026-12-21T16:21:30Z'),
      ...more,
    }),
  );
}

const inside = (url: URL) => (row: { readonly day?: string }) =>
  (row.day ?? '') >= (url.searchParams.get('start_day') ?? '') &&
  (row.day ?? '') <= (url.searchParams.get('end_day') ?? '');

/** What each path answers: a JSON body, or a whole Response. */
export type Answers = Readonly<Record<string, (url: URL, body: unknown) => unknown>>;

export const ANSWERS: Answers = {
  '/api/v1/ledger': () => ledgerAnswer(),
  '/api/v1/transactions:search': (url) =>
    toWire(
      SearchTransactionsResponseSchema,
      create(SearchTransactionsResponseSchema, { transactions: SAMPLE_ROWS.filter(inside(url)) }),
    ),
  '/api/v1/ledger:queryNetWorth': (url) =>
    toWire(
      QueryNetWorthResponseSchema,
      create(QueryNetWorthResponseSchema, { netWorthDays: SAMPLE_WORTH.filter(inside(url)) }),
    ),
  '/api/v1/backupStatus': () =>
    toWire(
      BackupStatusSchema,
      create(BackupStatusSchema, {
        name: 'backupStatus',
        state: BackupStatus_State.SUCCEEDED,
        lastBackupTime: at('2026-12-21T09:10:00Z'),
      }),
    ),
};

/** Answers the page's calls and records them. */
export function serve(more: Answers = {}): { path: string; body: unknown }[] {
  const answers = { ...ANSWERS, ...more };
  const calls: { path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'https://money.example.test');
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ path: url.pathname, body });
    const answer = answers[url.pathname]?.(url, body);
    return Promise.resolve(answer instanceof Response ? answer : Response.json(answer ?? {}));
  });
  return calls;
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
