import { describe, expect, it } from 'vitest';
import { buildContent, type Content } from '../src/content.ts';
import type { TriggerConfig } from '../src/config.ts';
import type { DiffResult } from '../src/diff.ts';
import { DIFF_JSON_MAX } from '../src/limits.ts';
import { evaluate, keptDiff } from '../src/triggers.ts';

const text = (...lines: string[]): Content => ({ lines, keys: lines, number: null, availability: null });
const value = (number: string | null, availability: string | null = null): Content => ({
  lines: [`v ${String(number)} ${String(availability)}`],
  keys: [],
  number,
  availability,
});

const T = Date.parse('2026-10-01T10:00:00Z');

describe('AnyChangeTrigger (against the notified state)', () => {
  const trigger: TriggerConfig = { kind: 'any_change', minLines: 3, minPercent: 50 };

  it('fires at its floors of lines and share, else BELOW_THRESHOLD', () => {
    const base = text('a', 'b', 'c', 'd');
    expect(evaluate(trigger, base, base, text('a', 'b', 'c', 'x'))).toMatchObject({
      fired: false,
      reason: 'BELOW_THRESHOLD',
      added: 1,
      removed: 1,
    });
    expect(evaluate(trigger, base, base, text('a', 'b', 'x', 'y'))).toMatchObject({
      fired: true,
      reason: null,
      summary: '新增 2 行，删除 2 行',
    });
  });
});

describe('edges between the previous check and this one', () => {
  it('TextTrigger: appears fires only where the previous check lacked it (a reappearance fires again)', () => {
    const trigger: TriggerConfig = { kind: 'text_appears', text: 'In Stock' };
    const notified = text('sold out');
    expect(evaluate(trigger, notified, notified, text('in stock now')).fired).toBe(true);
    expect(evaluate(trigger, text('in stock'), text('in stock now'), text('in stock, hurry')).fired).toBe(false);
    // Notified "in stock", sold out at the previous check, back now: news.
    expect(evaluate(trigger, text('in stock'), text('sold out'), text('in stock again')).fired).toBe(true);
    const gone: TriggerConfig = { kind: 'text_disappears', text: 'sale' };
    expect(evaluate(gone, text('big sale'), text('big sale'), text('no deals')).summary).toBe('关注的文字消失了');
  });

  it('NumberTrigger: thresholds are crossed from the previous check, change_percent is against the notified value', () => {
    const lower: TriggerConfig = { kind: 'number', upper: null, lower: 100, changePercent: 0, label: '' };
    expect(evaluate(lower, value('120'), value('110'), value('99'))).toMatchObject({
      fired: true,
      previous: '110',
      current: '99',
      summary: '数值降到下限以下',
    });
    expect(evaluate(lower, value('120'), value('99'), value('95')).fired).toBe(false);
    const upper: TriggerConfig = { kind: 'number', upper: 10, lower: null, changePercent: 0, label: '' };
    expect(evaluate(upper, value('5'), value('5'), value('10')).fired).toBe(true);
    const share: TriggerConfig = { kind: 'number', upper: null, lower: null, changePercent: 50, label: '' };
    expect(evaluate(share, value('200'), value('150'), value('99'))).toMatchObject({
      fired: true,
      previous: '200',
      current: '99',
    });
    expect(evaluate(share, value('200'), value('150'), value('120')).fired).toBe(false);
  });

  it('NumberTrigger: a direction fires on any move that way, from its share of the notified value on if it has one', () => {
    const base = { kind: 'number', upper: null, lower: null, changePercent: 0, label: '' } as const;
    const down: TriggerConfig = { ...base, direction: 'down' };
    expect(evaluate(down, value('120'), value('120'), value('119'))).toMatchObject({
      fired: true,
      previous: '120',
      current: '119',
      summary: '数值变小了',
    });
    expect(evaluate(down, value('120'), value('120'), value('130')).fired).toBe(false);
    const up: TriggerConfig = { ...base, direction: 'up' };
    expect(evaluate(up, value('120'), value('120'), value('121')).summary).toBe('数值变大了');
    const farDown: TriggerConfig = { ...down, changePercent: 10 };
    expect(evaluate(farDown, value('100'), value('95'), value('94')).fired).toBe(false);
    expect(evaluate(farDown, value('100'), value('95'), value('90')).fired).toBe(true);
    expect(evaluate(farDown, value('100'), value('105'), value('120')).fired).toBe(false);
  });

  it('DateTrigger: an earlier day than before, or one that comes before a given day', () => {
    const day = (date?: string): Content => ({ ...text(date ?? 'none'), ...(date === undefined ? {} : { date }) });
    const earlier: TriggerConfig = { kind: 'date', earlier: true, before: null };
    const march = day('2027-03-18');
    expect(evaluate(earlier, march, march, day('2027-03-17'))).toMatchObject({
      fired: true,
      previous: '2027-03-18',
      current: '2027-03-17',
      summary: '日期提前了',
    });
    expect(evaluate(earlier, march, march, day('2027-04-01'))).toMatchObject({
      fired: false,
      summary: '日期有变化，未达条件',
    });
    const before: TriggerConfig = { kind: 'date', earlier: false, before: '2027-02-01' };
    expect(evaluate(before, march, march, day('2027-02-01')).fired).toBe(false);
    expect(evaluate(before, march, march, day('2027-01-31')).summary).toBe('日期早于 2027-02-01 了');
    // Told already: the day only moves on this side of the given one.
    expect(evaluate(before, march, day('2027-01-31'), day('2027-01-20')).fired).toBe(false);
    expect(evaluate(earlier, march, march, day()).fired).toBe(false);
  });

  it('AvailabilityTrigger: any change, or only becoming buyable', () => {
    const any: TriggerConfig = { kind: 'availability', onlyWhenAvailable: false };
    const buyable: TriggerConfig = { kind: 'availability', onlyWhenAvailable: true };
    const notified = value(null, 'InStock');
    expect(evaluate(any, notified, notified, value(null, 'OutOfStock')).fired).toBe(true);
    expect(evaluate(buyable, notified, notified, value(null, 'OutOfStock')).fired).toBe(false);
    expect(evaluate(buyable, notified, value(null, 'OutOfStock'), value(null, 'PreOrder'))).toMatchObject({
      fired: true,
      previous: 'OutOfStock',
      current: 'PreOrder',
      summary: '可以购买了',
    });
  });
});

describe('the lines a trigger on one value shows', () => {
  const rent = (amount: string): Content => ({ ...value(amount), lines: ['Rent', `${amount} yuan`] });
  const linesOf = ({ diff }: { readonly diff: DiffResult }) => diff.ops.map(({ text: line }) => line);
  const none = { kind: 'number', upper: null, lower: null, changePercent: 0, label: '' } as const;

  it('start at the previous check, where its value does', () => {
    const down: TriggerConfig = { ...none, direction: 'down' };
    const fell = evaluate(down, rent('3750'), rent('3900'), rent('3850'));
    expect(fell).toMatchObject({ fired: true, previous: '3900', current: '3850', since: 'previous' });
    expect(linesOf(fell)).toEqual(['3900 yuan', '3850 yuan']);
    const rose = evaluate(down, rent('3750'), rent('3900'), rent('3950'));
    expect(rose).toMatchObject({ fired: false, summary: '数值有变化，未达条件', since: 'previous' });
    expect(linesOf(rose)).toEqual(['3900 yuan', '3950 yuan']);
    const day = (date: string): Content => ({ ...text(date), date });
    const earlier: TriggerConfig = { kind: 'date', earlier: true, before: null };
    expect(linesOf(evaluate(earlier, day('2027-03-01'), day('2027-04-01'), day('2027-03-20')))).toEqual([
      '2027-04-01',
      '2027-03-20',
    ]);
  });

  it('start at the notified text for a share of its number, and where only the settings changed', () => {
    const share: TriggerConfig = { ...none, changePercent: 10 };
    const moved = evaluate(share, rent('100'), rent('95'), rent('90'));
    expect(moved).toMatchObject({ fired: true, previous: '100', since: 'notified' });
    expect(linesOf(moved)).toEqual(['100 yuan', '90 yuan']);
    expect(linesOf(evaluate({ ...none, direction: 'down' }, rent('100'), rent('95'), rent('95')))).toEqual([
      '100 yuan',
      '95 yuan',
    ]);
  });
});

describe('NewItemTrigger (against the notified keys)', () => {
  it('counts keys the notified state lacks', () => {
    const trigger: TriggerConfig = { kind: 'new_item', minItems: 2 };
    const notified: Content = { lines: ['A', 'B'], keys: ['1', '2'], number: null, availability: null };
    const one: Content = { lines: ['A', 'B', 'C'], keys: ['1', '2', '3'], number: null, availability: null };
    const two: Content = { lines: ['A', 'B', 'C', 'D'], keys: ['1', '2', '3', '4'], number: null, availability: null };
    expect(evaluate(trigger, notified, one, one)).toMatchObject({ fired: false, reason: 'TRIGGER_NOT_MET' });
    expect(evaluate(trigger, notified, one, two)).toMatchObject({ fired: true, summary: '新增 2 项' });
  });
});

describe('the kept diff and stage 3 for triggers', () => {
  it('keeps at most 200 lines of at most 500 characters, and at most 32 KiB of them as stored', () => {
    const any = { kind: 'any_change', minLines: 1, minPercent: 0 } as const;
    const short = keptDiff(
      evaluate(any, text(), text(), text(...Array.from({ length: 300 }, (_, i) => `line ${String(i)}`))).diff,
    );
    expect(short.lines).toHaveLength(200);
    expect(short.truncated).toBe(true);
    const long = keptDiff(
      evaluate(any, text(), text(), text(...Array.from({ length: 300 }, (_, i) => `${'x'.repeat(600)}${String(i)}`)))
        .diff,
    );
    expect(long.lines[0]?.text.length).toBe(500);
    expect(long.truncated).toBe(true);
    // Chinese text is three bytes a character: a row's diff stays within DIFF_JSON_MAX whatever the lines hold.
    const cjk = keptDiff(
      evaluate(any, text(), text(), text(...Array.from({ length: 300 }, (_, i) => `${'汉'.repeat(600)}${String(i)}`)))
        .diff,
    );
    expect(new TextEncoder().encode(JSON.stringify(cjk.lines)).byteLength).toBeLessThanOrEqual(DIFF_JSON_MAX);
    expect(cjk.lines.length).toBeGreaterThan(0);
    expect(cjk.truncated).toBe(true);
  });

  it('reads the number from unmasked lines, and a missing value is VALUE_MISSING', () => {
    const raw = { lines: ['Visitors 1,234', 'Price: 99.50'], items: null, availability: null, truncated: false };
    const normalize = { ignoredLines: [], defaultMasks: true, maskNumbers: true };
    const built = buildContent(
      raw,
      normalize,
      {
        kind: 'number',
        upper: null,
        lower: 50,
        changePercent: 0,
        label: 'Price:',
      },
      T,
    );
    expect(built.ok && built.content.number).toBe('99.5');
    expect(built.ok && built.content.lines).toEqual(['Visitors ⟨数字⟩', 'Price: ⟨数字⟩']);
    expect(buildContent(raw, normalize, { kind: 'availability', onlyWhenAvailable: false }, T)).toEqual({
      ok: false,
      failure: 'VALUE_MISSING',
    });
  });
});

describe('frozen semantic context', () => {
  const trigger: TriggerConfig = { kind: 'any_change', minLines: 1, minPercent: 0 };

  it('keeps neighboring evidence for an insertion deep in a page on both sides', () => {
    const original = Array.from({ length: 100 }, (_, index) => `Section ${String(index)}`);
    const before = text(...original);
    const after = text(...original.slice(0, 80), 'Applications are now open.', ...original.slice(80));
    const result = evaluate(trigger, before, before, after);
    expect(result.beforeContext).toContain('Section 79');
    expect(result.afterContext).toContain('Applications are now open.');
    expect(result.contextTruncated).toBe(false);
    expect(result.beforeContext).not.toContain('Section 0');
  });

  it('marks extraction and bounded context losses explicitly', () => {
    const before = text('Old page');
    const after = text(...Array.from({ length: 100 }, (_, index) => `${String(index)} ${'汉'.repeat(600)}`));
    const result = evaluate(trigger, before, before, after);
    expect(result.contextTruncated).toBe(true);
    expect(result.afterContext.length).toBeLessThanOrEqual(40);
    expect(new TextEncoder().encode(JSON.stringify(result.afterContext)).byteLength).toBeLessThanOrEqual(8 * 1024);
    expect(evaluate(trigger, before, before, { ...text('New page'), truncated: true }).contextTruncated).toBe(true);
  });
});
