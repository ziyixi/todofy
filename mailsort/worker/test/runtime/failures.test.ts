/**
 * Retry gates, bounded recovery, and Model Router failures by the shared error contract, with fixed priorities and
 * only synthetic upstreams: write gates and retries, read recovery, and model capacity/outage/config/content/batch
 * failure handling.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { ClassificationProvider, Mode, SettingsSchema } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { PRIORITY_LABELS } from '../../src/priority.ts';
import { MAILS, type SyntheticMail } from '../fakes/fixtures.ts';
import { MODEL_ENDPOINT } from '../fakes/upstream.ts';
import { DAY, HOUR, MINUTE, op, startHarness, T0, type Harness } from './harness.ts';
import { checkGoogleCalls, decision, deliver, failModifies, gmailLabels, modifies, setMode } from './helpers.ts';

const SECOND = 1000;
let h: Harness;
let now = T0;

async function seedPriorities(target: Harness): Promise<void> {
  for (const [i, label] of PRIORITY_LABELS.entries()) {
    const gmailId = target.up.gmail.createUserLabel(label.displayName, true);
    await target.sql(
      `INSERT INTO labels (id, seq, display_name, description, enabled, gmail_id, gmail_state, keep_in_inbox, create_time, update_time, etag) VALUES (?, ?, ?, ?, 1, ?, 'linked', ?, ?, ?, 'e')`,
      label.id,
      i + 1,
      label.displayName,
      label.description,
      gmailId,
      label.keepInInbox ? 1 : 0,
      T0,
      T0,
    );
  }
  await target.sql(`INSERT INTO meta (key, value) VALUES ('priority_started_at', ?)`, String(T0));
}

async function setup(bindings: Record<string, string> = {}): Promise<void> {
  now = T0;
  h = await startHarness({ bindings });
  await seedPriorities(h);
  await h.step(now);
  await setMode(h, Mode.LIVE);
  await h.sql(`UPDATE meta SET value = '0' WHERE key = 'next_model_at'`);
}

async function step(): Promise<void> {
  now += 5 * MINUTE;
  await h.step(now);
}

async function ledger(id: string): Promise<unknown> {
  return h.sql(`SELECT state, last_code FROM ledger WHERE message_id = ? ORDER BY id`, id);
}

async function intended(id: string): Promise<void> {
  const failing = failModifies(h, 503);
  deliver(h, { ...MAILS.bankEn, id }, now + MINUTE);
  await step();
  failing.off();
  expect(await ledger(id)).toEqual([{ state: 'intended', last_code: 'message_modify_503' }]);
}

const mail = (i: number): SyntheticMail => ({ ...MAILS.bankEn, id: `fad${i.toString(16).padStart(13, '0')}` });

function fail(reason: string, code: number, retryAfterSeconds = 0): void {
  Object.assign(h.up.claude, { errorReason: reason, errorCode: code, retryAfterSeconds });
}

/** The owner saves `settings` while the next request that `matches` is on its way, so the pass that sent it read none of it. */
function saveDuring(
  matches: (url: URL) => boolean,
  paths: string[],
  settings: MessageInitShape<typeof SettingsSchema>,
): void {
  const handle = h.up.handle.bind(h.up);
  h.up.handle = async (request) => {
    if (matches(new URL(request.url))) {
      h.up.handle = handle;
      await h.api.updateSettings({
        settings: create(SettingsSchema, { name: 'settings', ...settings }),
        updateMask: { paths },
        requestId: op(),
      });
    }
    return handle(request);
  };
}
const toModel = (url: URL): boolean => url.href === MODEL_ENDPOINT;
const CODEX = { classificationProvider: ClassificationProvider.CODEX };

async function nextModelAt(): Promise<number> {
  return Number((await h.sql<{ value: string }>(`SELECT value FROM meta WHERE key = 'next_model_at'`))[0]?.value);
}

afterEach(async () => {
  checkGoogleCalls(h);
  await h.dispose();
});

describe('write gates and retries', () => {
  it('retries the same ledger row after a 503, preserving UNREAD', async () => {
    await setup();
    const id = 'abc0000000000101';
    await intended(id);
    await step();
    expect(await ledger(id)).toEqual([{ state: 'applied', last_code: null }]);
    expect(gmailLabels(h, id)).toEqual(['CATEGORY_UPDATES', 'UNREAD', h.up.gmail.labelIdByName('P2')].sort());
    expect(await h.sql(`SELECT count(*) AS n FROM ledger WHERE message_id = ?`, id)).toEqual([{ n: 1 }]);
  });

  it('refuses a retry after shadow stops live writes', async () => {
    await setup();
    const id = 'abc0000000000102';
    await intended(id);
    await setMode(h, Mode.SHADOW);
    const count = modifies(h).length;
    await step();
    expect(modifies(h)).toHaveLength(count);
    expect(await ledger(id)).toEqual([{ state: 'failed', last_code: 'mode_changed' }]);
    expect(await decision(h, id)).toMatchObject({ outcome: 'suggested', label_id: 'p2' });
    expect(gmailLabels(h, id)).toContain('INBOX');
  });

  it('holds an intended retry at the daily cap without reading the mail first', async () => {
    await setup();
    const id = 'abc0000000000109';
    await intended(id);
    const settings = await h.api.getSettings({ name: 'settings' });
    await h.sql(
      `INSERT INTO usage (day, applied) VALUES ('2026-10-01', ?) ON CONFLICT (day) DO UPDATE SET applied = excluded.applied`,
      settings.dailyWriteLimit,
    );
    const before = h.up.gmail.calls.length;
    await step();
    expect(h.up.gmail.calls.slice(before).filter((call) => call.url.includes(`/messages/${id}`))).toEqual([]);
    expect(await ledger(id)).toEqual([{ state: 'intended', last_code: 'message_modify_503' }]);
  });

  it('checks label enablement again before retry', async () => {
    await setup();
    const id = 'abc0000000000103';
    await intended(id);
    await h.sql(`UPDATE labels SET enabled = 0 WHERE id = 'p2'`);
    const count = modifies(h).length;
    await step();
    expect(modifies(h)).toHaveLength(count);
    expect(await ledger(id)).toEqual([{ state: 'failed', last_code: 'label_disabled' }]);
  });

  it('does not apply retired auth/trust conditions to a retry', async () => {
    await setup();
    const id = 'abc0000000000104';
    await intended(id);
    await h.sql(`UPDATE labels SET trust = 1 WHERE id = 'p2'`);
    await h.sql(`UPDATE decisions SET dmarc = 0 WHERE message_id = ?`, id);
    await step();
    expect(await ledger(id)).toEqual([{ state: 'applied', last_code: null }]);
  });

  it('leaves mail the owner archived under another label alone', async () => {
    await setup();
    const id = 'abc0000000000105';
    await intended(id);
    const own = h.up.gmail.createUserLabel('Owner work');
    h.up.gmail.ownerModify(id, [own], ['INBOX']);
    const count = modifies(h).length;
    await step();
    expect(modifies(h)).toHaveLength(count);
    expect(await ledger(id)).toEqual([{ state: 'failed', last_code: 'mail_changed' }]);
    expect(gmailLabels(h, id)).toEqual(['CATEGORY_UPDATES', 'UNREAD', own].sort());
  });

  it('counts a retry against the same run cap as new mail', async () => {
    await setup();
    await h.api.updateSettings({
      settings: create(SettingsSchema, { name: 'settings', runWriteLimit: 1 }),
      updateMask: { paths: ['run_write_limit'] },
      requestId: op(),
    });
    const first = 'abc0000000000106';
    const second = 'abc0000000000107';
    const failing = failModifies(h, 503);
    deliver(h, { ...MAILS.bankEn, id: first }, now + MINUTE);
    deliver(h, { ...MAILS.bankEn, id: second }, now + 2 * MINUTE);
    await step();
    failing.off();
    const count = modifies(h).length;
    await step();
    expect(modifies(h).length - count).toBe(1);
    expect(
      await h.sql(
        `SELECT state, count(*) AS n FROM ledger WHERE message_id IN (?, ?) GROUP BY state ORDER BY state`,
        first,
        second,
      ),
    ).toEqual([
      { state: 'applied', n: 1 },
      { state: 'intended', n: 1 },
    ]);
    expect(await h.api.getSettings({ name: 'settings' })).toMatchObject({ effectiveMode: Mode.LIVE });
    await step();
    expect(await ledger(first)).toEqual([{ state: 'applied', last_code: null }]);
    expect(await ledger(second)).toEqual([{ state: 'applied', last_code: null }]);
  });

  it('waits for the next UTC day at the daily cap without switching to shadow', async () => {
    await setup();
    await h.api.updateSettings({
      settings: create(SettingsSchema, { name: 'settings', dailyWriteLimit: 1 }),
      updateMask: { paths: ['daily_write_limit'] },
      requestId: op(),
    });
    await h.sql(
      `INSERT INTO usage (day, applied) VALUES ('2026-10-01', 1) ON CONFLICT (day) DO UPDATE SET applied = 1`,
    );
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000108' }, now + MINUTE);
    await step();
    expect(await ledger('abc0000000000108')).toEqual([]);
    expect(modifies(h)).toEqual([]);
    expect(await h.sql(`SELECT not_before FROM pending`)).toEqual([{ not_before: T0 + DAY }]);
    expect(await h.api.getSettings({ name: 'settings' })).toMatchObject({ effectiveMode: Mode.LIVE });
    await h.step(T0 + DAY);
    expect(await ledger('abc0000000000108')).toEqual([{ state: 'applied', last_code: null }]);
  });

  it('keeps the deployment mode ceiling above all owner write requests', async () => {
    await setup({ MODE: 'shadow' });
    const id = 'abc0000000000109';
    deliver(h, { ...MAILS.bankEn, id }, now + MINUTE);
    await step();
    const gmailId = h.up.gmail.labelIdByName('P2') ?? '';
    await h.sql(
      `INSERT INTO ledger (id, message_id, label_id, gmail_label_id, archived, origin, state, create_time) VALUES ('leftover', ?, 'p2', ?, 1, 'auto', 'intended', ?)`,
      id,
      gmailId,
      now,
    );
    await step();
    expect(modifies(h)).toEqual([]);
    expect(await ledger(id)).toEqual([{ state: 'failed', last_code: 'mode_changed' }]);
  });
});

describe('read and model recovery', () => {
  it('skips a malformed/unreadable 400 and decides the message behind it', async () => {
    await setup();
    const poison = 'abc0000000000110';
    h.up.gmail.failWhen = (method, url) =>
      method === 'GET' && url.pathname.endsWith(`/messages/${poison}`) ? 400 : null;
    deliver(h, { ...MAILS.bankEn, id: poison }, now + MINUTE);
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000111' }, now + 2 * MINUTE);
    await step();
    expect(await decision(h, poison)).toMatchObject({ outcome: 'skipped', unsure_reason: 'unreadable' });
    expect(await decision(h, 'abc0000000000111')).toMatchObject({ label_id: 'p2' });
  });

  it('backs off a persistent 500 per message and stops after the existing seven tries', async () => {
    await setup();
    const poison = 'abc0000000000112';
    h.up.gmail.failWhen = (method, url) =>
      method === 'GET' && url.pathname.endsWith(`/messages/${poison}`) ? 500 : null;
    deliver(h, { ...MAILS.bankEn, id: poison }, now + MINUTE);
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000113' }, now + 2 * MINUTE);
    await step();
    expect(await h.sql(`SELECT attempts, not_before FROM pending WHERE message_id = ?`, poison)).toEqual([
      { attempts: 1, not_before: now + 5 * MINUTE },
    ]);
    now += 30_000;
    await h.step(now);
    expect(await decision(h, 'abc0000000000113')).toMatchObject({ label_id: 'p2' });
    for (let i = 0; i < 10 && (await decision(h, poison)) === undefined; i++) {
      const [row] = await h.sql<{ not_before: number }>(`SELECT not_before FROM pending WHERE message_id = ?`, poison);
      now = Math.max(now + MINUTE, row?.not_before ?? 0);
      await h.step(now);
    }
    expect(await decision(h, poison)).toMatchObject({ outcome: 'skipped', unsure_reason: 'unreadable' });
    expect(h.up.gmail.calls.filter((call) => call.url.includes(`/messages/${poison}`))).toHaveLength(7);
  });

  it('grades mail that arrives while only a failed mail waits for its retry, at the ordinary interval', async () => {
    await setup();
    const poison = 'abc0000000000114';
    h.up.gmail.failWhen = (method, url) =>
      method === 'GET' && url.pathname.endsWith(`/messages/${poison}`) ? 403 : null;
    deliver(h, { ...MAILS.bankEn, id: poison }, now + MINUTE);
    // The mail's fourth failure: its own next try is 40 minutes away.
    now += 2 * MINUTE;
    await h.step(now);
    await h.sql(`UPDATE pending SET attempts = 3, not_before = 0 WHERE message_id = ?`, poison);
    await h.sql(`UPDATE meta SET value = '0' WHERE key = 'next_model_at'`);
    await h.step(now);
    expect(await h.sql(`SELECT attempts, not_before FROM pending`)).toEqual([
      { attempts: 4, not_before: now + 40 * MINUTE },
    ]);
    expect(await h.sql(`SELECT value FROM meta WHERE key = 'next_model_at'`)).toEqual([
      { value: String(now + 15 * MINUTE) },
    ]);
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000115' }, now + MINUTE);
    await h.step(now + 15 * MINUTE);
    expect(await decision(h, 'abc0000000000115')).toMatchObject({ label_id: 'p2' });
    expect(await h.sql(`SELECT attempts FROM pending`)).toEqual([{ attempts: 4 }]);
  });

  it('never queues Gmail message IDs refused by the closed table', async () => {
    await setup();
    deliver(h, { ...MAILS.bankEn, id: 'invalid-gmail-id' }, now + MINUTE);
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000114' }, now + MINUTE);
    await step();
    expect(await decision(h, 'abc0000000000114')).toMatchObject({ label_id: 'p2' });
    expect(h.up.gmail.calls.some((call) => call.url.includes('invalid-gmail-id'))).toBe(false);
  });

  it('retains provider spend-limited mail and ignores old embeddings until the next UTC month', async () => {
    await setup();
    h.up.claude.spendLimit = true;
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000115' }, now + MINUTE);
    now += 5 * MINUTE;
    expect(await h.step(now)).toMatchObject({ code: 'claude_spend_limit', decided: 0, deferred: 1 });
    const november = Date.parse('2026-11-01T00:00:00Z');
    expect(await decision(h, 'abc0000000000115')).toBeUndefined();
    expect(await h.sql(`SELECT attempts, not_before FROM pending`)).toEqual([{ attempts: 0, not_before: november }]);
    await h.sql(
      `INSERT INTO examples (id, label_id, summary, origin, create_time) VALUES ('quota-example', 'p2', 'Synthetic statement', 'confirmation', ?)`,
      now,
    );
    h.up.claude.spendLimit = false;
    await step();
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000118' }, now + MINUTE);
    await h.step(T0 + DAY);
    expect(h.up.claude.calls).toHaveLength(1);
    expect(modifies(h)).toEqual([]);
    await h.step(november);
    expect(await decision(h, 'abc0000000000115')).toMatchObject({ outcome: 'applied', label_id: 'p2' });
    expect(await h.sql(`SELECT embedding FROM examples WHERE id = 'quota-example'`)).toEqual([{ embedding: null }]);
  });

  it('retries invalid model answers three times and records failure without a priority write or mandatory review', async () => {
    await setup();
    h.up.claude.badItems = true;
    const id = 'abc0000000000116';
    deliver(h, { ...MAILS.bankEn, id }, now + MINUTE);
    now += 5 * MINUTE;
    expect(await h.step(now)).toMatchObject({ code: 'claude_bad_answer', decided: 0 });
    expect(await h.sql(`SELECT attempts, not_before FROM pending`)).toEqual([
      { attempts: 1, not_before: now + 5 * MINUTE },
    ]);
    expect(await h.sql(`SELECT requests, cost_micros FROM claude_usage`)).toEqual([{ requests: 1, cost_micros: 7200 }]);
    expect(await decision(h, id)).toBeUndefined();
    for (let i = 0; i < 2; i++) {
      await step();
      const row = (await h.sql<{ not_before: number }>(`SELECT not_before FROM pending WHERE message_id = ?`, id))[0];
      if (row !== undefined) now = row.not_before - 5 * MINUTE;
    }
    expect(await decision(h, id)).toMatchObject({
      outcome: 'unsure',
      unsure_reason: 'model_unavailable',
      label_id: null,
      shown: 0,
    });
    expect(modifies(h)).toEqual([]);
    expect(await h.sql(`SELECT id FROM review`)).toEqual([]);
  });

  it('keeps the resync cursor-first order and includes recent pre-cutover mail', async () => {
    await setup();
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000117' }, T0 - MINUTE);
    deliver(h, { ...MAILS.bankEn, id: 'abc0000000000118' }, now + MINUTE);
    let injected = false;
    h.up.gmail.afterCall = (method, url) => {
      if (
        !injected &&
        method === 'GET' &&
        url.pathname.endsWith('/messages') &&
        url.searchParams.get('labelIds') === 'INBOX'
      ) {
        injected = true;
        deliver(h, { ...MAILS.bankEn, id: 'abc0000000000119' }, now);
      }
    };
    h.up.gmail.oldestHistoryId = h.up.gmail.historyId + 1;
    await step();
    h.up.gmail.oldestHistoryId = 0;
    await step();
    expect(injected).toBe(true);
    expect(await decision(h, 'abc0000000000117')).toMatchObject({ outcome: 'applied', label_id: 'p2' });
    expect(await decision(h, 'abc0000000000118')).toMatchObject({ label_id: 'p2' });
    await h.step(now + HOUR);
    expect(await decision(h, 'abc0000000000119')).toMatchObject({ label_id: 'p2' });
  });

  it('clears 14-day content while off without contacting Gmail', async () => {
    await setup();
    const id = 'abc0000000000120';
    deliver(h, { ...MAILS.bankEn, id }, now + MINUTE);
    await step();
    const hash = (await decision(h, id))?.['sender_hash'];
    await setMode(h, Mode.OFF);
    const before = h.up.gmail.calls.length;
    const pass = await h.step(T0 + 20 * DAY);
    expect(pass.code).toBe('off');
    expect(h.up.gmail.calls).toHaveLength(before);
    expect(await decision(h, id)).toMatchObject({
      content_cleared: 1,
      sender_hash: hash,
      subject: null,
      sender: null,
      summary: null,
      sender_domain: null,
    });
  });
});

describe('model failures', () => {
  it('defers the whole pass on a rate limit, honoring Retry-After, without burning attempts', async () => {
    await setup();
    fail('MODEL_RATE_LIMIT', 8, 600);
    deliver(h, mail(1), T0 + MINUTE);
    deliver(h, mail(2), T0 + MINUTE);
    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ code: 'claude_rate_limit', decided: 0, deferred: 2 });
    expect(await h.sql(`SELECT attempts, not_before FROM pending`)).toEqual([
      { attempts: 0, not_before: T0 + 12 * MINUTE },
      { attempts: 0, not_before: T0 + 12 * MINUTE },
    ]);
    expect(await nextModelAt()).toBe(T0 + 12 * MINUTE);
    const recorded = await h.sql<{ value: string }>(`SELECT value FROM meta WHERE key = 'claude_error_detail'`);
    expect(JSON.parse(recorded[0]?.value ?? '')).toEqual({
      code: 'claude_rate_limit',
      since: T0 + 2 * MINUTE,
      reason: 'MODEL_RATE_LIMIT',
      rpcCode: 8,
    });
    await h.step(T0 + 7 * MINUTE);
    expect(h.up.claude.calls).toHaveLength(1);
    fail('', 0);
    expect(await h.step(T0 + 12 * MINUTE)).toMatchObject({ decided: 2, applied: 2 });
    expect(
      await h.sql(`SELECT value FROM meta WHERE key IN ('model_deferrals', 'claude_error', 'claude_error_detail')`),
    ).toEqual([]);
  });

  it('keeps mail through an outage longer than five hours, backing off from 5 minutes to an hour', async () => {
    await setup();
    fail('MODEL_UNAVAILABLE', 14);
    deliver(h, mail(1), T0 + MINUTE);
    let at = T0 + 2 * MINUTE;
    const waits: number[] = [];
    for (let pass = 0; pass < 9; pass++) {
      expect(await h.step(at)).toMatchObject({ code: 'claude_unavailable', decided: 0 });
      const next = await nextModelAt();
      waits.push((next - at) / MINUTE);
      at = next;
    }
    expect(waits).toEqual([5, 10, 20, 40, 60, 60, 60, 60, 60]);
    expect(at - T0).toBeGreaterThan(5 * HOUR);
    expect(await h.sql(`SELECT attempts FROM pending`)).toEqual([{ attempts: 0 }]);
    expect(await decision(h, mail(1).id)).toBeUndefined();
    fail('', 0);
    expect(await h.step(at)).toMatchObject({ decided: 1, applied: 1 });
    expect(await decision(h, mail(1).id)).toMatchObject({ outcome: 'applied', label_id: 'p2' });
  });

  it('retries a configuration failure hourly without attempts, and at once after a settings save', async () => {
    await setup();
    fail('MODEL_AUTH', 16);
    deliver(h, mail(1), T0 + MINUTE);
    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ code: 'claude_auth', decided: 0, deferred: 0 });
    expect(await h.sql(`SELECT attempts FROM pending`)).toEqual([{ attempts: 0 }]);
    expect(await nextModelAt()).toBe(T0 + 2 * MINUTE + HOUR);
    await h.step(T0 + 30 * MINUTE);
    expect(h.up.claude.calls).toHaveLength(1);
    fail('', 0);
    await h.clock(T0 + 31 * MINUTE);
    await h.api.updateSettings({
      settings: create(SettingsSchema, { name: 'settings', runWriteLimit: 10 }),
      updateMask: { paths: ['run_write_limit'] },
      requestId: op(),
    });
    expect(await nextModelAt()).toBe(T0 + 31 * MINUTE);
    expect(await h.step(T0 + 32 * MINUTE)).toMatchObject({ decided: 1, applied: 1 });
    expect(h.up.claude.calls).toHaveLength(2);
  });

  it('asks a model selected while the old one was failing at once', async () => {
    for (const [reason, code] of [
      ['MODEL_AUTH', 16],
      ['MODEL_UNAVAILABLE', 14],
      ['MODEL_SPEND_LIMIT', 8],
    ] as const) {
      await setup();
      fail(reason, code);
      deliver(h, mail(1), T0 + MINUTE);
      saveDuring(toModel, ['classification_provider'], CODEX);
      expect(await h.step(T0 + 2 * MINUTE), reason).toMatchObject({ decided: 0, deferred: 0 });
      expect(h.up.claude.calls, reason).toHaveLength(1);
      expect(await h.step(T0 + 2 * MINUTE + SECOND), reason).toMatchObject({ code: 'ok', decided: 1, applied: 1 });
      expect(h.up.codex.calls, reason).toHaveLength(1);
      if (reason !== 'MODEL_SPEND_LIMIT') await h.dispose();
    }
  });

  it('asks a model selected while a pass was about to wait for Claude’s next month at once', async () => {
    await setup();
    await h.sql(`INSERT INTO meta (key, value) VALUES ('claude_limited_month', '2026-10')`);
    deliver(h, mail(1), T0 + MINUTE);
    saveDuring((url) => url.pathname.endsWith('/history'), ['classification_provider'], CODEX);
    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ code: 'claude_spend_limit', deferred: 0 });
    expect(await h.step(T0 + 2 * MINUTE + SECOND)).toMatchObject({ code: 'ok', decided: 1, applied: 1 });
    expect(h.up.claude.calls).toEqual([]);
  });

  it('retries a configuration failure at once when a save came while the request was on its way', async () => {
    await setup();
    fail('MODEL_AUTH', 16);
    deliver(h, mail(1), T0 + MINUTE);
    saveDuring(toModel, ['run_write_limit'], { runWriteLimit: 10 });
    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ code: 'claude_auth', decided: 0 });
    fail('', 0);
    expect(await h.step(T0 + 2 * MINUTE + SECOND)).toMatchObject({ decided: 1, applied: 1 });
  });

  it('caps a content-dependent invalid request at three tries, and a timeout at the ordinary seven', async () => {
    await setup();
    fail('MODEL_INVALID_REQUEST', 3);
    deliver(h, mail(1), T0 + MINUTE);
    let at = T0 + 2 * MINUTE;
    for (const attempts of [1, 2]) {
      expect(await h.step(at)).toMatchObject({ code: 'claude_bad_input', decided: 0 });
      expect(await h.sql(`SELECT attempts FROM pending`)).toEqual([{ attempts }]);
      at = await nextModelAt();
    }
    await h.step(at);
    expect(await h.sql(`SELECT count(*) AS n FROM pending`)).toEqual([{ n: 0 }]);
    expect(await decision(h, mail(1).id)).toMatchObject({ outcome: 'unsure', unsure_reason: 'model_unavailable' });
    fail('MODEL_TIMEOUT', 4);
    deliver(h, mail(2), at + MINUTE);
    await h.sql(`UPDATE meta SET value = '0' WHERE key = 'next_model_at'`);
    expect(await h.step(at + 2 * MINUTE)).toMatchObject({ code: 'claude_timeout' });
    expect(await h.sql(`SELECT attempts FROM pending`)).toEqual([{ attempts: 1 }]);
    await h.sql(`UPDATE pending SET attempts = 3, not_before = 0`);
    await h.sql(`UPDATE meta SET value = '0' WHERE key = 'next_model_at'`);
    await h.step(at + 3 * MINUTE);
    expect(await h.sql(`SELECT attempts FROM pending`)).toEqual([{ attempts: 4 }]);
    await h.sql(`UPDATE pending SET attempts = 6, not_before = 0`);
    await h.sql(`UPDATE meta SET value = '0' WHERE key = 'next_model_at'`);
    await h.step(at + 4 * MINUTE);
    expect(await h.sql(`SELECT count(*) AS n FROM pending`)).toEqual([{ n: 0 }]);
    expect(await decision(h, mail(2).id)).toMatchObject({ outcome: 'unsure', unsure_reason: 'model_unavailable' });
    expect(modifies(h)).toEqual([]);
  });

  it('holds a Codex spend limit hourly like configuration, not for the rest of the month', async () => {
    await setup();
    await h.api.updateSettings({
      settings: create(SettingsSchema, { name: 'settings', classificationProvider: ClassificationProvider.CODEX }),
      updateMask: { paths: ['classification_provider'] },
      requestId: op(),
    });
    Object.assign(h.up.codex, { errorReason: 'MODEL_SPEND_LIMIT', errorCode: 8 });
    deliver(h, mail(1), T0 + MINUTE);
    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ code: 'codex_spend_limit', decided: 0, deferred: 0 });
    expect(await h.sql(`SELECT attempts FROM pending`)).toEqual([{ attempts: 0 }]);
    expect(await nextModelAt()).toBe(T0 + 2 * MINUTE + HOUR);
    expect(await h.sql(`SELECT value FROM meta WHERE key = 'claude_limited_month'`)).toEqual([]);
  });

  it('retries a failed batch one mail at a time, so only the mail the model cannot answer is given up', async () => {
    await setup();
    h.up.claude.poison = mail(2).id;
    for (const i of [1, 2, 3]) deliver(h, mail(i), T0 + MINUTE);
    let at = T0 + 2 * MINUTE;
    expect(await h.step(at)).toMatchObject({ code: 'claude_bad_answer', decided: 0 });
    for (let pass = 0; pass < 10 && (await h.sql(`SELECT 1 AS x FROM pending`)).length > 0; pass++) {
      at = Math.max(at + 30_000, await nextModelAt());
      await h.step(at);
    }
    expect(h.up.claude.calls[0]).toHaveLength(3);
    expect(h.up.claude.calls.slice(1).every((call) => call.length === 1)).toBe(true);
    expect(await decision(h, mail(1).id)).toMatchObject({ outcome: 'applied', label_id: 'p2' });
    expect(await decision(h, mail(3).id)).toMatchObject({ outcome: 'applied', label_id: 'p2' });
    expect(await decision(h, mail(2).id)).toMatchObject({ outcome: 'unsure', unsure_reason: 'model_unavailable' });
  });
});
