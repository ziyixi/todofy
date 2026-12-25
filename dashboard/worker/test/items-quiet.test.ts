/** The errors that open no item but may be why another is there (src/items/quiet.ts), from synthetic statuses. */
import { describe, expect, it } from 'vitest';
import { cardOf } from '../src/signal-cards.ts';
import { causeOf } from '../src/items/cards.ts';
import { quietErrors } from '../src/items/quiet.ts';
import { REGISTRY } from '../src/registry.ts';
import { NOW, signal, status } from './v2-fixtures.ts';

const HOUR = 3_600_000;

describe('the errors of which the owner misses nothing', () => {
  it("are those of a fresh status whose card says so, by their app, never another's or an old one's", () => {
    const paused = [signal('send_paused'), signal('pending_stale')];
    const statuses = {
      'mail-hero': status('mail-hero', { signals: paused }),
      todofy: status('todofy', { signals: [signal('processing_paused')] }, NOW - 6 * HOUR),
      tasks: status('tasks'),
    };
    expect([...quietErrors(REGISTRY.signals, statuses, NOW)]).toEqual(['mail-hero/send_paused']);
  });

  it('explain what waits because of a pause the owner chose, by the real cards', () => {
    const quiet = quietErrors(
      REGISTRY.signals,
      { 'mail-hero': status('mail-hero', { signals: [signal('send_paused')] }) },
      NOW,
    );
    const waiting = cardOf(REGISTRY.signals, 'mail-hero', 'pending_stale');
    expect(causeOf(waiting, 'mail-hero', quiet)).toBe('mail-hero/send_paused');
  });
});
