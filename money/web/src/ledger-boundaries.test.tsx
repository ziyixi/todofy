/** Partial reads, retried writes and one synthetic month's totals on the real page. */
import { fireEvent, screen, within } from '@testing-library/react';
import { LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { importPart, transactions } from './api.ts';
import { answerRows, ledgerAnswer, NOW, serve, show } from './test/world.tsx';

const day = '2026-08-04';
const range = { start: day, end: day };
const payment = (day: string, cents: number) => ({
  day,
  amountCents: cents,
  kind: Kind.SPENDING,
  merchant: 'Synthetic shop',
  category: '餐饮',
  parentCategory: '吃',
  account: 'Card',
});

it('follows the next transaction page without changing the requested range', async () => {
  const tokens: string[] = [];
  serve({
    '/api/v1/transactions:search': (url) => {
      const token = url.searchParams.get('page_token') ?? '';
      tokens.push(token);
      return { ...answerRows([payment(day, token ? 200 : 100)])(url), ...(!token ? { next_page_token: 'next' } : {}) };
    },
  });
  expect((await transactions(range)).map((row) => row.amountCents)).toEqual([100, 200]);
  expect(tokens).toEqual(['', 'next']);
});

it('sends the same request ID after an import reply is lost', async () => {
  let first = true;
  const calls = serve({
    '/api/v1/ledger:import': () => {
      if (first) {
        first = false;
        return Response.json({ error: { code: 503, status: 'UNAVAILABLE', message: '' } }, { status: 503 });
      }
      return ledgerAnswer();
    },
  });
  await importPart({ ...range, entries: [] });
  expect(calls).toHaveLength(2);
  expect(calls[0]?.body).toMatchObject({ request_id: expect.any(String) as string });
  expect(calls[1]?.body).toEqual(calls[0]?.body);
});

const renderChoice = async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  serve({
    '/api/v1/transactions:search': answerRows([
      payment('2025-08-04', 10_000),
      ...[1, 2, 3].map((i) => ({ ...payment(`2026-07-0${i}`, 10_000), account: 'Checking' })),
      payment('2026-07-04', 50_000),
      { ...payment(day, -100_000), account: 'Checking', kind: Kind.INCOME, category: '工资', parentCategory: '' },
      payment(day, 30_000),
      { ...payment(day, 15_000), kind: Kind.TRANSFER, category: '', parentCategory: '' },
    ]),
  });
  show();
  const august = await screen.findByRole('button', { name: /^8 月，收入/ });
  expect(august).toHaveAccessibleName(/收入 \$1,000/);
  fireEvent.click(august);
};

it('shows savings for the selected month and includes what stayed in checking', async () => {
  await renderChoice();
  expect(screen.getByText('存下的比例').parentElement).toHaveTextContent('70%');
  fireEvent.click(screen.getByRole('button', { name: /^存下来，/ }));
  expect(within(screen.getByRole('dialog')).getByText('留在活期')).toBeVisible();
});

it('compares from the earlier month and excludes transfers in an account detail', async () => {
  await renderChoice();
  const chart = screen.getByRole('group', { name: '从去年同期到这一段，每一类多花或少花多少' });
  const labels = [...chart.querySelectorAll('.pc-chart-strong')].map((n) => n.textContent);
  expect(labels.slice(0, 2)).toEqual(['去年同期', '$100']);
  expect(labels.slice(-2)).toEqual(['这一段', '$300']);
  fireEvent.click(screen.getByRole('button', { name: '按账户' }));
  fireEvent.click(screen.getByRole('button', { name: /^Card，/ }));
  expect(within(screen.getByRole('dialog')).getByText(/8 月付出去/).parentElement).toHaveTextContent('$300');
});
