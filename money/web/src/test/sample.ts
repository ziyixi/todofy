/**
 * Two years of an invented person's ledger, made from a fixed seed: every name and amount is made up. The tests, the
 * built page's check (ui_check.json) and a local preview all read it.
 */
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import { LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type { NetWorthDaySchema, TransactionSchema } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import { makeBook } from '../model/book.ts';

type SampleRow = Required<Omit<MessageInitShape<typeof TransactionSchema>, '$typeName' | '$unknown'>>;
type SampleWorth = Required<Omit<MessageInitShape<typeof NetWorthDaySchema>, '$typeName' | '$unknown'>>;

export const FIRST = '2025-01-01';
export const LAST = '2026-12-21';

const BANK = '活期账户';
const CARD = '日常信用卡';
const TRAVEL = '旅行信用卡';

/** The same numbers every time (Park and Miller). */
function numbers(seed: number) {
  let state = seed;
  const next = () => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647;
  return {
    between: (low: number, high: number) => low + next() * (high - low),
    one: (names: readonly string[]) => names[Math.floor(next() * names.length)] ?? '',
  };
}

interface Habits {
  readonly year: number;
  readonly pay: number;
  readonly rent: number;
  readonly groceries: readonly [count: number, price: number];
  readonly meals: readonly [count: number, price: number];
  readonly rides: number;
  readonly orders: number;
  /** Month, day, merchant, category, dollars: what is bought once. */
  readonly once: readonly (readonly [month: number, day: number, who: string, part: string, dollars: number])[];
  /** Month, first day, payments on the way. */
  readonly trips: readonly (readonly [month: number, day: number, count: number])[];
}

const LAST_YEAR: Habits = {
  year: 2025,
  pay: 3260,
  rent: 2250,
  groceries: [7, 0.97],
  meals: [7, 0.9],
  rides: 4,
  orders: 3,
  once: [
    [5, 8, '平板店', '数码', 620],
    [11, 28, '网上商城', '数码', 210],
    [6, 3, '航空公司', '机票', 540],
    [6, 21, '湖边旅馆', '住宿', 910],
    [10, 10, '山里民宿', '住宿', 300],
    [12, 6, '航空公司', '机票', 430],
  ],
  trips: [
    [6, 20, 7],
    [10, 10, 4],
    [12, 15, 3],
  ],
};

const THIS_YEAR: Habits = {
  year: 2026,
  pay: 3420,
  rent: 2350,
  groceries: [6, 1.04],
  meals: [11, 1],
  rides: 3,
  orders: 2,
  once: [
    [2, 14, '山里民宿', '住宿', 260],
    [3, 24, '电脑店', '数码', 1499],
    [4, 2, '航空公司', '机票', 620],
    [4, 17, '海边旅馆', '住宿', 780],
    [6, 9, '键盘店', '数码', 138],
    [8, 3, '航空公司', '机票', 1240],
    [8, 14, '老城酒店', '住宿', 1650],
    [9, 19, '手机店', '数码', 899],
    [11, 27, '耳机店', '数码', 249],
    [12, 4, '航空公司', '机票', 480],
    [12, 19, '滑雪小屋', '住宿', 420],
  ],
  trips: [
    [2, 14, 3],
    [4, 16, 7],
    [8, 13, 12],
    [12, 18, 4],
  ],
};

const TOP: Readonly<Record<string, string>> = {
  房租: '住',
  水电网: '住',
  家居: '住',
  买菜: '吃',
  外食: '吃',
  打车: '出行',
  加油停车: '出行',
  数码: '买东西',
  衣服日用: '买东西',
  机票: '旅行',
  住宿: '旅行',
  路上花的: '旅行',
  保险: '保险和订阅',
  手机和订阅: '保险和订阅',
  看病运动: '健康和其他',
  其他: '健康和其他',
};

const two = (value: number) => String(value).padStart(2, '0');

class Pen {
  readonly rows: SampleRow[] = [];
  readonly year: number;

  constructor(year: number) {
    this.year = year;
  }

  private put(
    month: number,
    day: number,
    dollars: number,
    row: Omit<SampleRow, 'day' | 'amountCents' | 'accountEnding' | 'pending'>,
  ) {
    const date = `${this.year}-${two(month)}-${two(day)}`;
    if (date > LAST) return;
    this.rows.push({
      ...row,
      accountEnding: '',
      day: date,
      amountCents: Math.round(dollars * 100),
      pending: date >= '2026-12-20',
    });
  }

  spend(at: readonly [month: number, day: number], merchant: string, part: string, dollars: number, account = CARD) {
    const row = { merchant, account, category: part, parentCategory: TOP[part] ?? '' };
    this.put(...at, dollars, { ...row, kind: Kind.SPENDING, excluded: false });
  }

  earn(at: readonly [month: number, day: number], merchant: string, dollars: number) {
    const row = { merchant, account: BANK, category: '', parentCategory: '' };
    this.put(...at, -dollars, { ...row, kind: Kind.INCOME, excluded: false });
  }

  move(at: readonly [month: number, day: number], merchant: string, dollars: number, account = BANK) {
    const row = { merchant, account, category: '', parentCategory: '' };
    this.put(...at, dollars, { ...row, kind: Kind.TRANSFER, excluded: false });
  }

  leaveOut(at: readonly [month: number, day: number], merchant: string, dollars: number) {
    const row = { merchant, account: CARD, category: '其他', parentCategory: TOP['其他'] ?? '' };
    this.put(...at, dollars, { ...row, kind: Kind.SPENDING, excluded: true });
  }
}

type Numbers = ReturnType<typeof numbers>;

/** What comes every month on the same day: pay, transfers to savings, bills. */
function fixed(pen: Pen, habits: Habits, month: number, { between }: Numbers): void {
  const last = new Date(Date.UTC(habits.year, month, 0)).getUTCDate();
  pen.earn([month, 15], '公司工资', habits.pay);
  pen.earn([month, last], '公司工资', habits.pay);
  pen.earn([month, 28 > last ? last : 28], '活期利息', between(28, 46));
  if (month % 3 === 0) pen.earn([month, 18], '基金分红', between(180, 320));
  pen.move([month, 16], '转到券商账户', month === 3 ? 2600 : 600);
  pen.move([month, 17], '转到养老账户', 400);
  pen.move([month, 18], '转到应急存款', month === 3 ? 900 : 150);
  pen.move([month, 25], '信用卡还款', 1800);
  pen.move([month, 26], '信用卡还款', -1800, CARD);
  pen.spend([month, 1], '公寓房租', '房租', month < 9 ? habits.rent : habits.rent + 100, BANK);
  pen.spend([month, 12], '宽带', '水电网', 60);
  pen.spend([month, 18], '电费和燃气', '水电网', 62 + 46 * Math.cos((month / 6) * Math.PI) ** 2);
  pen.spend([month, 5], '车险', '保险', habits.pay / 26, BANK);
  pen.spend([month, 8], '手机套餐', '手机和订阅', 45);
  pen.spend([month, 14], '音乐会员', '手机和订阅', 10.99);
  pen.spend([month, 20], '视频会员', '手机和订阅', 15.49);
  pen.spend([month, 2], '健身房', '看病运动', 39);
}

/** What is bought on any day. */
function everyday(pen: Pen, habits: Habits, month: number, { between, one }: Numbers): void {
  const last = new Date(Date.UTC(habits.year, month, 0)).getUTCDate();
  const day = (): [number, number] => [month, Math.floor(between(1, last + 1))];
  const [shops, shopPrice] = habits.groceries;
  for (let index = 0; index < shops; index++)
    pen.spend(day(), one(['街角超市', '街角超市', '周末仓储店', '亚洲超市']), '买菜', between(38, 112) * shopPrice);
  const [meals, mealPrice] = habits.meals;
  for (let index = 0; index < meals; index++) {
    const where = one(['拉面馆', '巷口咖啡', '巷口咖啡', '川菜馆', '披萨店', '食堂外卖', '寿司吧']);
    pen.spend(day(), where, '外食', (where === '巷口咖啡' ? between(5, 12) : between(17, 64)) * mealPrice);
  }
  for (let index = 0; index < habits.rides; index++) pen.spend(day(), '打车', '打车', between(12, 38));
  for (let index = 0; index < 2; index++) pen.spend(day(), '加油站', '加油停车', between(36, 54));
  for (let index = 0; index < habits.orders; index++)
    pen.spend(day(), one(['网上商城', '服装店', '日用杂货店']), '衣服日用', between(18, 110));
  if (month % 2 === 0) pen.spend(day(), '家居店', '家居', between(28, 170));
  pen.spend(day(), one(['礼物', '捐款', '理发店', '药房']), '其他', between(25, 90));
}

function yearOfRows(habits: Habits, seed: number): SampleRow[] {
  const pen = new Pen(habits.year);
  const random = numbers(seed);
  for (let month = 1; month <= 12; month++) {
    fixed(pen, habits, month, random);
    everyday(pen, habits, month, random);
  }
  pen.earn([3, 20], '年度奖金', habits.year === 2026 ? 5200 : 4600);
  pen.earn([4, 22], '退税', 1180);
  for (const [month, day, who, part, dollars] of habits.once) pen.spend([month, day], who, part, dollars, TRAVEL);
  for (const [month, first, count] of habits.trips)
    for (let index = 0; index < count; index++) {
      const who = random.one(['当地餐馆', '景点门票', '火车票', '纪念品店']);
      pen.spend([month, first + (index % 4)], who, '路上花的', random.between(14, 96), TRAVEL);
    }
  if (habits.year === 2026) {
    pen.move([8, 2], '从券商账户转回', -2400);
    pen.spend([9, 30], '手机店', '数码', -60, TRAVEL);
    pen.leaveOut([10, 6], '替朋友垫付', 210);
  }
  return pen.rows;
}

export const SAMPLE_ROWS: readonly SampleRow[] = [
  ...yearOfRows(LAST_YEAR, 20_251_221),
  ...yearOfRows(THIS_YEAR, 20_261_221),
].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));

/** The net worth on the last day of each month and on the ledger's last day. */
function worthOf(rows: readonly SampleRow[]): SampleWorth[] {
  const { between } = numbers(7);
  let worth = 86_000_00;
  return Array.from({ length: 24 }, (_, index) => {
    const [year, month] = [2025 + Math.floor(index / 12), (index % 12) + 1];
    const end = `${year}-${two(month)}-${two(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;
    const counted = rows.filter((row) => row.day.startsWith(end.slice(0, 7)) && !row.excluded);
    const saved = counted.filter((row) => row.kind !== Kind.TRANSFER).reduce((sum, row) => sum - row.amountCents, 0);
    worth = Math.round(worth * (1 + between(-0.028, 0.041))) + saved + 380_00;
    return { day: end < LAST ? end : LAST, assetsCents: worth + 2_140_00, debtsCents: 2_140_00 };
  });
}

export const SAMPLE_WORTH: readonly SampleWorth[] = worthOf(SAMPLE_ROWS);
export const SAMPLE_BOOK = makeBook(SAMPLE_ROWS, { start: FIRST, end: LAST, missing: [] });
