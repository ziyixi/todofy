import { describe, expect, it } from 'vitest';
import { registry } from '../test/fixtures';
import { askedItem, asking, itemSummary, report } from '../test/ops-fixtures';
import { askOf, handlerLine, handlerTone, itemWord, lossSentence, openItems, ownerWaiting } from './items';
import { cardOf, OWNER_QUESTION } from './signals';

const REG = registry();
const line = (patch: Parameters<typeof itemSummary>[0]) => handlerLine(REG, itemSummary(patch));

describe('who has an item', () => {
  it('is said in one line for each way it can stand', () => {
    const cause = { app: 'mail-hero', code: 'inbound_silent', object: '' };
    const said: [Parameters<typeof itemSummary>[0], string][] = [
      [{ state: 'new', handler: 'home' }, 'Home 正在等它自己恢复'],
      [{ state: 'in_progress', handler: 'home' }, 'Home 正在重试'],
      [{ state: 'fixed_pending_verify', handler: 'home' }, 'Home 试过了，正在等它恢复'],
      [{ state: 'new', handler: 'claude' }, '等 Claude 来修'],
      [{ state: 'in_progress', handler: 'claude' }, 'Claude 在修'],
      [
        { state: 'new', handler: 'claude', report: report({ result: 'failed', pull_request: null }) },
        'Claude 上次没修好，会再来',
      ],
      [{ state: 'fixed_pending_verify', handler: 'claude', report: report() }, 'Claude 改好了，Home 在看它好没好'],
      [{ state: 'new', handler: 'owner' }, '要你做一步'],
      [{ state: 'new', handler: 'owner', report: asking({ ask: 'login', step: '合成的一步' }) }, '要你做一步'],
      [{ state: 'new', handler: 'owner', report: asking() }, '等你回答'],
      [{ state: 'fixed_pending_verify', handler: 'owner' }, '你做完了，Home 在看它好没好'],
      [{ app: 'todofy', state: 'new', handler: undefined, cause }, '跟着邮件 › 收件的「新邮件没有进来」一起好'],
      [{ state: 'shelved' }, '先放着'],
      [{ active: false }, '已经恢复，Home 再看几个小时就关掉'],
      [{ state: 'closed', active: false }, '已经恢复'],
      [{ state: 'closed', active: false, report: report() }, 'Claude 修好了'],
      [{ state: 'closed', active: true }, '你关掉的'],
      [{ state: 'harmless', active: true }, '看过，不用改'],
    ];
    expect(said.map(([patch]) => line(patch))).toEqual(said.map(([, words]) => words));
  });

  it('stands out only while it is the owner’s turn', () => {
    expect(handlerTone(askedItem())).toBe('warn');
    expect(handlerTone(askedItem({ state: 'fixed_pending_verify' }))).toBe('info');
    expect(handlerTone(askedItem({ active: false }))).toBe('ok');
    expect(handlerTone(askedItem({ state: 'closed' }))).toBe('neutral');
  });

  it('is a word or two on a dense line', () => {
    expect(
      [askedItem(), itemSummary(), itemSummary({ active: false }), itemSummary({ state: 'shelved' })].map(itemWord),
    ).toEqual(['等你', '还没好', '刚恢复', '先放着']);
  });
});

describe('what is asked of the owner', () => {
  it('is the open question of the repair, with what it found', () => {
    expect(askOf(REG, askedItem())).toEqual({
      question: true,
      text: '可以删掉合成的旧表吗？',
      summary: '合成：旧表没有人再读，删掉就不会再满。',
      at: '2026-09-29T15:30:00.000Z',
    });
  });

  it('is the step the repair asks for, else the one on the error’s card', () => {
    const step = askedItem({ report: asking({ ask: 'login', step: '在合成的服务重新登录' }) });
    expect(askOf(REG, step)).toMatchObject({ question: false, text: '在合成的服务重新登录' });
    // A card of the real registry whose step only the owner can take.
    const card = (REG.signals ?? []).find(({ repair, source }) => repair === 'owner' && source !== '*')!;
    expect(askOf(REG, askedItem({ app: card.source, code: card.code, report: undefined }))).toMatchObject({
      question: false,
      text: card.owner_step,
      summary: null,
    });
  });

  it('is nothing while someone else has the item, once it is answered, or once the error is gone', () => {
    expect(askOf(REG, itemSummary())).toBeNull();
    expect(askOf(REG, askedItem({ handler: 'claude', report: asking({ answer: true }) }))).toBeNull();
    expect(askOf(REG, askedItem({ active: false }))).toBeNull();
    // The owner's own question has no error that could go away.
    expect(askOf(REG, askedItem({ app: 'dashboard', code: OWNER_QUESTION, active: false }))).not.toBeNull();
  });
});

describe('the open items', () => {
  it('stand each in one part: the owner’s, what is missing now, the rest, what recovered', () => {
    const items = [
      itemSummary({ name: 'opsItems/M-1' }),
      askedItem({ name: 'opsItems/M-2' }),
      itemSummary({ name: 'opsItems/M-3', app: 'links', code: 'backup_stale' }),
      itemSummary({ name: 'opsItems/M-4', active: false }),
      itemSummary({ name: 'opsItems/M-5', code: 'synthetic_unknown_code' }),
    ];
    const parts = Object.entries(openItems(REG, items)).map(([part, own]) => [
      part,
      (own as typeof items).map(({ name }) => name),
    ]);
    expect(Object.fromEntries(parts)).toEqual({
      owner: ['opsItems/M-2'],
      now: ['opsItems/M-1'],
      rest: ['opsItems/M-3', 'opsItems/M-5'],
      recovered: ['opsItems/M-4'],
    });
    expect(ownerWaiting({ items })).toBe(1);
  });

  it('say what they cost by their card, and that nobody wrote it down yet without one', () => {
    expect(lossSentence(REG, itemSummary())).toBe(`${cardOf(REG, 'mail-hero', 'inbound_silent')?.loss_text ?? ''}。`);
    const harmless = (REG.signals ?? []).find(({ loss, source }) => loss === 'nothing' && source !== '*')!;
    expect(lossSentence(REG, { app: harmless.source, code: harmless.code })).toBe('你不会察觉到什么。');
    expect(lossSentence(REG, { app: 'mail-hero', code: 'synthetic_unknown_code' })).toMatch(/^还没有登记/);
    expect(lossSentence(REG, { app: 'dashboard', code: OWNER_QUESTION })).toBeNull();
  });
});
