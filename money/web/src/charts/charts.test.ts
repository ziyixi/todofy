import { mountChart, type Drawing } from '@ziyixi/ui-charts';
import { monthOf } from '../model/months.ts';
import { balance } from './balance.ts';
import { bridge } from './bridge.ts';
import { halves } from './halves.ts';
import { payments } from './payments.ts';
import { monthAt, strip } from './strip.ts';

/** Paints a drawing on the page; without a layout engine it is 720 px wide. */
function paint(drawing: Drawing): HTMLElement {
  const host = document.createElement('div');
  document.body.append(host);
  mountChart(host, drawing);
  return host;
}

const names = (host: Element) =>
  [...host.querySelectorAll('[role="button"], [role="img"]')].map((mark) => mark.getAttribute('aria-label'));
const january = monthOf('2026-01-01');

describe('strip', () => {
  const months = [0, 1, 2].map((index) => ({
    month: january + index,
    income: 500_000,
    total: 300_000,
    spent: [{ name: '吃', cents: 300_000, colour: 4 as const }],
  }));

  it('calls a negative difference overspending', () => {
    const host = paint(
      strip({
        months: months.map((each) => ({ ...each, income: 200_000 })),
        chosen: { from: january, to: january },
        pick: vi.fn(),
      }),
    );
    expect(names(host)[0]).toContain('多花 $1,000');
  });

  it('takes one month at a click and dims the ones outside the choice', () => {
    const pick = vi.fn();
    const host = paint(strip({ months, chosen: { from: january, to: january + 1 }, pick }));
    host.querySelectorAll('[role="button"]')[2]?.dispatchEvent(new MouseEvent('click'));
    expect(pick).toHaveBeenCalledWith(january + 2);
    expect(host.querySelectorAll('.pc-chart-column[data-dim]')).toHaveLength(1);
    expect(names(host)[0]).toContain('存下 $2,000');
  });

  it('says what a month cost with a refund larger than what was bought in its category', () => {
    const trip = { name: '旅行', cents: -94_000, colour: 5 as const };
    const refunded = months.map((each) => ({ ...each, total: each.total - 94_000, spent: [...each.spent, trip] }));
    const host = paint(strip({ months: refunded, chosen: { from: january, to: january }, pick: vi.fn() }));
    expect(names(host)[0]).toContain('花掉 $2,060');
    expect(names(host)[0]).toContain('存下 $2,940');
  });

  it('knows the month under the pointer, and the nearest one beside the strip', () => {
    expect([0, 60, 359, 720, 9_999].map((x) => monthAt(x, 720, 12))).toEqual([0, 0, 5, 11, 11]);
  });
});

describe('balance', () => {
  it('stacks gains above zero and losses below it, and leaves an unknown month open', () => {
    const host = paint(
      balance({
        label: '净资产',
        months: [january, january + 1],
        series: [
          { name: '自己存下的', colour: 6, values: [200_000, null] },
          { name: '其余', colour: 'neutral', values: [-50_000, null] },
        ],
        chosen: { from: january, to: january + 1 },
        sum: '变化',
      }),
    );
    expect(names(host)[0]).toContain('变化 +$1,500');
    expect(names(host)[1]).toContain('不全');
    expect(host.querySelectorAll('.balance-zero')).toHaveLength(1);
  });
});

describe('bridge', () => {
  it('walks from one sum to the other, a step a reason', () => {
    const pick = vi.fn();
    const host = paint(
      bridge({
        label: '为什么',
        from: { name: '去年同期', cents: 100_000 },
        to: { name: '这一段', cents: 130_000 },
        steps: [
          { name: '吃', cents: 50_000, colour: 4, pick },
          { name: '出行', cents: -20_000, colour: 7, pick: vi.fn() },
        ],
      }),
    );
    expect(names(host)).toEqual(['吃，+$500', '出行，−$200']);
    expect(host.textContent).toContain('$1,300');
    host.querySelector('.bridge-step')?.dispatchEvent(new MouseEvent('click'));
    expect(pick).toHaveBeenCalledOnce();
  });
});

describe('the height of the bridge', () => {
  const height = (count: number) => {
    const steps = Array.from({ length: count }, (_, at) => ({
      name: `类别${at}`,
      cents: 1_000,
      colour: 4 as const,
      pick: vi.fn(),
    }));
    const from = { name: '去年同期', cents: 0 };
    const host = paint(bridge({ label: '为什么', from, to: { name: '这一段', cents: count * 1_000 }, steps }));
    return Number(host.querySelector('svg')?.getAttribute('height'));
  };

  it('stays that of the charts beside it, however many categories changed', () => {
    expect(height(8)).toBe(190);
    expect(height(2)).toBeLessThan(190);
  });

  it('gives a finger room on a touch screen', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(height(8)).toBe(280);
    vi.unstubAllGlobals();
  });
});

describe('halves', () => {
  it('says how often and how much each time, before and after', () => {
    const times = (count: number, each: number) => ({ count, each, cents: count * each });
    const item = { name: '外食', then: times(4, 2_000), now: times(6, 2_500), byCount: 4_500, byPrice: 2_500 };
    const host = paint(halves({ label: '次数和价钱', items: [item], colour: 4 }));
    expect(names(host).join()).toMatch(/次数 4 变 6.*平均每次 \$20\.00 变 \$25\.00.*一共 \+\$70/);
  });
});

describe('payments', () => {
  const CARD = { name: '卡', ending: '' };
  it('draws a dot a payment and dims the ones outside the chosen months', () => {
    const row = {
      merchant: '拉面馆',
      kind: 'spending',
      group: '吃',
      category: '外食',
      account: '卡',
      bank: CARD,
    } as const;
    const rows = [
      { ...row, day: '2026-01-05', month: january, cents: 2_000 },
      { ...row, day: '2026-02-05', month: january + 1, cents: 3_000 },
    ];
    const chosen = { from: january + 1, to: january + 1 };
    const host = paint(
      payments({ label: '每一笔', rows, window: { from: january, to: january + 2 }, chosen, colour: 4 }),
    );
    expect(host.querySelectorAll('.payment')).toHaveLength(2);
    expect(host.querySelectorAll('.payment[data-dim]')).toHaveLength(1);
  });
});
