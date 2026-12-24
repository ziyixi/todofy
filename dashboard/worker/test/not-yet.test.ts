/**
 * What was never set up (src/not-yet.ts), on a registry of three synthetic entries: one Home asks for its status, one it
 * probes, and one it reads neither way. The projection's side, which opens no item for these errors, is in
 * items-store.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { nextNotYet, storedNotYet, type NotYetDoc, type NotYetInput } from '../src/not-yet.ts';
import type { RegistryDef } from '../src/registry-types.ts';

const registry = (...ids: string[]): Pick<RegistryDef, 'entries'> => ({
  entries: ids.map((id) => ({ id })) as unknown as RegistryDef['entries'],
});
const APPS = registry('home', 'old-app', 'asked', 'probed', 'unread');
/** Home knows the first two; the others were registered since. */
const KNOWN: NotYetDoc = { known: ['home', 'old-app'], codes: [] };

const error = (source: string, code = 'not_configured') => ({ source, code });
/** What a tick read: nothing answers yet, unless `input` says otherwise. */
const read = (input: Partial<NotYetInput> = {}): NotYetInput => ({
  registry: APPS,
  present: [],
  statuses: { 'old-app': { status: null }, asked: { status: null } },
  probes: { probed: null },
  ...input,
});
const ANSWERED = { status: { ok: true } } as unknown as NotYetInput['statuses'][string];

describe('what never worked yet', () => {
  it('counts every app registered at the first tick as known, so its errors are failures', () => {
    expect(nextNotYet(null, read({ present: [error('asked'), error('old-app')] }))).toEqual({
      known: ['home', 'old-app', 'asked', 'probed', 'unread'],
      codes: [],
    });
  });

  it('keeps what a new app reports from its first read, and nothing of an app that worked before', () => {
    const next = nextNotYet(
      KNOWN,
      read({ present: [error('asked'), error('probed', 'unreachable'), error('old-app')] }),
    );
    expect(next).toEqual({
      known: ['home', 'old-app', 'unread'],
      codes: ['asked/not_configured', 'probed/unreachable'],
    });
    // Not known yet, a new app may still find more that is missing.
    const more = nextNotYet(next, read({ present: [error('asked'), error('asked', 'no_key')] }));
    expect(more.codes).toEqual(['asked/no_key', 'asked/not_configured']);
  });

  it('knows an app once its status or its probe answered, and one it reads neither way at once', () => {
    const before = nextNotYet(KNOWN, read());
    expect(before.known).toEqual(['home', 'old-app', 'unread']);
    const answers = { statuses: { asked: ANSWERED }, probes: { probed: { ok: false } } };
    expect(nextNotYet(before, read(answers)).known).toEqual(['home', 'old-app', 'unread', 'asked']);
    expect(nextNotYet(before, read({ probes: { probed: { ok: true } } })).known).toContain('probed');
    // An app that worked once stays known when it stops answering.
    expect(nextNotYet({ known: ['asked'], codes: [] }, read()).known).toContain('asked');
  });

  it('keeps an error of an app that works since until it went away once; its return is a failure', () => {
    const present = [error('asked')];
    const first = nextNotYet(KNOWN, read({ present }));
    const working = nextNotYet(first, read({ present, statuses: { asked: ANSWERED } }));
    expect(working.known).toContain('asked');
    expect(nextNotYet(working, read({ present, statuses: { asked: ANSWERED } })).codes).toEqual([
      'asked/not_configured',
    ]);
    // Another error of the app is new: it worked before that.
    const both = nextNotYet(working, read({ present: [...present, error('asked', 'backup_failed')] }));
    expect(both.codes).toEqual(['asked/not_configured']);
    const gone = nextNotYet(working, read({ statuses: { asked: ANSWERED } }));
    expect(gone.codes).toEqual([]);
    expect(nextNotYet(gone, read({ present })).codes).toEqual([]);
  });

  it("names Home's own errors by their source, and still knows an app that left the registry for a while", () => {
    // Home's entry is `home`, its errors' source `dashboard`.
    const fresh = nextNotYet(
      { known: [], codes: [] },
      { ...read(), registry: registry('home'), present: [error('dashboard')] },
    );
    expect(fresh).toEqual({ known: ['home'], codes: ['dashboard/not_configured'] });
    // A release that could not read the private part of the registry lacks its apps; their errors are no news after it.
    const without = nextNotYet({ known: ['asked'], codes: ['asked/x'] }, read({ registry: registry('home') }));
    expect(without).toEqual({ known: ['asked', 'home'], codes: [] });
    expect(nextNotYet(without, read({ present: [error('asked')] })).codes).toEqual([]);
  });

  it('is read by app and code, and is empty before a tick wrote it', () => {
    expect(storedNotYet(null)).toEqual([]);
    expect(storedNotYet({ known: [], codes: ['asked/no_key', 'probed/unreachable'] })).toEqual([
      { app: 'asked', code: 'no_key' },
      { app: 'probed', code: 'unreachable' },
    ]);
  });
});
