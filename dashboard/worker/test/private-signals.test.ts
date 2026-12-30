/** The pushed cards of the private apps' errors (src/private-signals.ts), on the synthetic registration's entries. */
import { describe, expect, it } from 'vitest';
import { homeCatalog } from '../src/private-catalog.ts';
import { PRIVATE_SIGNALS_MAX_BYTES, withPrivateSignals } from '../src/private-signals.ts';
import { cardOf } from '../src/signal-cards.ts';
import registration from './fixtures/private-catalog.json';

const { registry } = homeCatalog(JSON.stringify(registration));
const text = (cards: unknown, version: unknown = 1): string => JSON.stringify({ cards, version });

const STUCK = {
  source: 'demo-one',
  code: 'synthetic_stuck',
  name: '演示错误',
  loss: 'now',
  loss_text: '看不到新的演示',
  repair: 'claude',
  wait_minutes: 30,
};
const QUIET = { source: 'demo-one', code: 'synthetic_idle', name: '没事', loss: 'nothing', repair: 'self' };

describe('the pushed private cards', () => {
  it('stand beside the public ones, which gain the private causes that explain them', () => {
    const stuck = { ...STUCK, proof_hours: 48, fails_again: ['count'] };
    const cause = { source: 'demo-one', code: 'synthetic_stuck' };
    const follows = { ...QUIET, caused_by: [cause, { source: 'fleet', code: 'host_missing' }] };
    const joined = withPrivateSignals(
      registry,
      text([{ ...stuck, explains: [{ source: 'fleet', code: 'workload_job_failed' }] }, follows]),
    );
    expect(cardOf(joined.signals, 'demo-one', 'synthetic_stuck')).toEqual(stuck);
    expect(cardOf(joined.signals, 'demo-one', 'synthetic_idle')).toEqual(follows);
    const before = cardOf(registry.signals, 'fleet', 'workload_job_failed');
    const explained = cardOf(joined.signals, 'fleet', 'workload_job_failed');
    expect(explained).toEqual({ ...before, caused_by: [...(before?.caused_by ?? []), cause] });
    expect(joined.signals).toHaveLength(registry.signals.length + 2);
    expect(withPrivateSignals(registry, text([])).signals).toEqual(registry.signals);
  });

  it('are refused whole for a card Home cannot use', () => {
    const { loss_text: _text, ...untold } = STUCK;
    const { wait_minutes: _wait, ...unwaited } = STUCK;
    for (const body of [
      '',
      '[]',
      text({}),
      text([], 2),
      JSON.stringify({ cards: [], version: 1, extra: true }),
      text([7]),
      text([{ ...STUCK, extra: 1 }]),
      text([{ ...STUCK, code: 'Bad Code' }]),
      text([{ ...STUCK, loss: 'some' }]),
      text([{ ...STUCK, repair: 'anyone' }]),
      text([{ ...STUCK, name: '' }]),
      text([{ ...STUCK, name: '长'.repeat(301) }]),
      text([{ ...STUCK, wait_minutes: -1 }]),
      text([{ ...STUCK, stage: 'mail/inbound' }]),
      // A repair's own time goes with what shows a new failure sooner, and is for an error somebody repairs.
      text([{ ...STUCK, proof_hours: 48 }]),
      text([{ ...STUCK, fails_again: ['count'] }]),
      text([{ ...STUCK, proof_hours: 0, fails_again: ['count'] }]),
      text([{ ...STUCK, proof_hours: 961, fails_again: ['count'] }]),
      text([{ ...STUCK, proof_hours: 48, fails_again: [] }]),
      text([{ ...STUCK, proof_hours: 48, fails_again: ['Bad Code'] }]),
      text([{ ...QUIET, proof_hours: 48, fails_again: ['count'] }]),
      text([untold]),
      text([unwaited]),
      text([{ ...STUCK, repair: 'op' }]),
      text([{ ...STUCK, repair: 'owner' }]),
      // A step longer than the ops calls can carry (ops_agent.proto Step).
      text([{ ...STUCK, repair: 'owner', owner_step: '长'.repeat(201) }]),
      text([{ ...STUCK, op: 'refresh' }]),
      text([{ ...QUIET, repair: 'claude', wait_minutes: 30 }]),
      // Of a public app, of none, of any app, or twice.
      text([{ ...STUCK, source: 'fleet' }]),
      text([{ ...STUCK, source: 'nobody' }]),
      text([{ ...STUCK, source: '*' }]),
      text([STUCK, STUCK]),
      // A cause or a follower that is not there, and a circle through a public card.
      text([{ ...STUCK, caused_by: [] }]),
      text([{ ...STUCK, caused_by: [{ code: 'synthetic_idle' }] }]),
      text([{ ...STUCK, caused_by: [{ source: 'demo-one', code: 'synthetic_gone' }] }]),
      text([{ ...STUCK, explains: [{ source: 'fleet', code: 'synthetic_gone' }] }]),
      text([
        {
          ...STUCK,
          caused_by: [{ source: 'fleet', code: 'workload_job_failed' }],
          explains: [{ source: 'fleet', code: 'workload_job_failed' }],
        },
      ]),
    ])
      expect(() => withPrivateSignals(registry, body), body.slice(0, 200)).toThrow();
  });

  it('are refused over their bound, never cut to fit', () => {
    const body = text([STUCK]);
    const full = body + ' '.repeat(PRIVATE_SIGNALS_MAX_BYTES - new TextEncoder().encode(body).byteLength);
    expect(withPrivateSignals(registry, full).signals).toContainEqual(STUCK);
    expect(() => withPrivateSignals(registry, `${full} `)).toThrow('limit_exceeded');
  });
});
