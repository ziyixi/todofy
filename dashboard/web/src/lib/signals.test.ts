import { registry } from '../test/fixtures';
import { cardOf, heldName, lossOf, OWNER_QUESTION, signalHelp, signalName } from './signals';

const REG = registry();
const CARDS = REG.signals ?? [];

describe('signals', () => {
  it('names a code by the card of its own source, else by the one for any app', () => {
    expect(signalName(REG, 'mail-hero', 'inbound_silent')).toBe('新邮件没有进来');
    expect(signalName(REG, 'dashboard', 'actions_ci_failed')).toBe(cardOf(REG, 'dashboard', 'actions_ci_failed')?.name);
    // Home's own checks of any app, and why an entry is not ok.
    expect(cardOf(REG, 'tasks', 'app_unreachable')?.source).toBe('*');
    expect(signalName(REG, 'tasks', 'unreachable')).toBe('无法连接');
    // Home's entry shows Home's own findings.
    expect(cardOf(REG, 'home', 'tick_stale')?.source).toBe('dashboard');
    // The same code of two apps: each its own card.
    const shared = CARDS.filter(({ source, code }) => source !== '*' && code === 'backup_stale');
    expect(shared.length).toBeGreaterThan(1);
    for (const card of shared) expect(cardOf(REG, card.source, 'backup_stale')).toBe(card);
  });

  it("names a plugin's code of an app without its own card as every other app does", () => {
    expect(signalName(REG, 'demo-app', 'backup_failed')).toBe('上次备份失败');
    expect(signalHelp(REG, 'demo-app', 'backup_failed')).toBeNull();
  });

  it('calls a code nobody registered 未登记的错误 with its code, and says nothing about it: no sentence fits every code', () => {
    expect(signalName(REG, 'mail-hero', 'synthetic_unknown_code')).toBe('未登记的错误（synthetic_unknown_code）');
    expect(signalName(REG, 'mail-hero', 'toString')).toBe('未登记的错误（toString）');
    expect(signalHelp(REG, 'mail-hero', 'synthetic_unknown_code')).toBeNull();
    // A Home older than the cards serves none.
    const { signals: _, ...older } = REG;
    expect(signalName(older, 'mail-hero', 'inbound_silent')).toBe('未登记的错误（inbound_silent）');
  });

  it("knows what an error costs the owner, never guesses it, and counts the owner's own question as no loss", () => {
    expect(lossOf(REG, 'mail-hero', 'inbound_silent')).toBe('now');
    expect(lossOf(REG, 'links', 'backup_stale')).toBe('later');
    expect(lossOf(REG, 'mail-hero', 'synthetic_unknown_code')).toBe('unknown');
    expect(lossOf(REG, 'dashboard', OWNER_QUESTION)).toBe('nothing');
    expect(signalName(REG, 'dashboard', OWNER_QUESTION)).toBe('你问的一件事');
  });

  it('says of every card what the owner loses, and the step that is only theirs', () => {
    for (const card of CARDS) {
      const help = signalHelp(REG, card.source, card.code);
      expect(help?.loss === null, `${card.source}/${card.code}`).toBe(card.loss === 'nothing');
      if (card.repair === 'owner') expect(help?.next).toBe(`需要你：${card.owner_step ?? ''}。`);
      else expect(help?.next).toBe(card.repair === 'self' ? '会自己好，不用处理。' : null);
    }
    expect(new Set(CARDS.map(({ repair }) => repair)).size).toBe(4);
  });

  it("names what holds a part: the owner's own shed as the guard names it, else the signal", () => {
    expect(heldName(REG, 'mail-hero', 'owner_shed')).toBe('手动降载');
    const holds = REG.flows.flatMap((flow) =>
      flow.stages.flatMap((stage) => (stage.hold_signals ?? []).map((code) => ({ entry: stage.entry ?? '', code }))),
    );
    expect(holds.length).toBeGreaterThan(0);
    for (const { entry, code } of holds) expect(heldName(REG, entry, code), `${entry} ${code}`).not.toMatch(/未登记/);
  });
});
