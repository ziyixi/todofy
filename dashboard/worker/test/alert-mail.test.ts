import { describe, expect, it } from 'vitest';
import {
  ALERT_MAIL_URL, CRITICAL_UNREAD_MS, MAILS_PER_DAY, NO_ALERT_MAIL, REMAIL_MS, activeConditions, alertMailConfig, alertMessage,
  runAlertMail, type AlertFacts, type MailFetch,
} from '../src/alert-mail.ts';
import { HOUR_MS } from '../src/time.ts';

const NOW = Date.parse('2026-12-08T18:00:00Z');
const CONFIG = { key: 're_synthetic_key_000', from: 'Home <home@example.test>', to: 'owner@example.test' };

function facts(overrides: Partial<AlertFacts> = {}): AlertFacts {
  return { now: NOW, last_read_at: NOW - HOUR_MS, brief_unread_ms: 26 * HOUR_MS, agent_missing: false, criticals: [], time_zone: null,
    ...overrides };
}

function recorder(status = 200) {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const fetcher: MailFetch = (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body as string) as Record<string, unknown> });
    return Promise.resolve(new Response('{}', { status }));
  };
  return { calls, fetcher };
}

describe('alert mail configuration', () => {
  it('needs a sending key, a sender and the owner address', () => {
    expect(alertMailConfig({ ALERT_MAIL_API_KEY: CONFIG.key, ALERT_MAIL_FROM: CONFIG.from, ACCESS_OWNER: CONFIG.to })).toEqual(CONFIG);
    expect(alertMailConfig({ ALERT_MAIL_FROM: CONFIG.from, ACCESS_OWNER: CONFIG.to })).toBeNull();
    expect(alertMailConfig({ ALERT_MAIL_API_KEY: CONFIG.key, ACCESS_OWNER: CONFIG.to })).toBeNull();
    expect(alertMailConfig({ ALERT_MAIL_API_KEY: 'not-a-resend-key', ALERT_MAIL_FROM: CONFIG.from, ACCESS_OWNER: CONFIG.to })).toBeNull();
    expect(alertMailConfig({ ALERT_MAIL_API_KEY: CONFIG.key, ALERT_MAIL_FROM: 'Home <home@example.test>\r\nBcc: x@example.test',
      ACCESS_OWNER: CONFIG.to })).toBeNull();
  });
});

describe('alert mail conditions', () => {
  it('judges the unread brief like the brief, and never before the first read or without a policy', () => {
    expect(activeConditions(facts({ last_read_at: NOW - 27 * HOUR_MS })).keys).toEqual(['brief_unread_long']);
    expect(activeConditions(facts({ last_read_at: NOW - 25 * HOUR_MS })).keys).toEqual([]);
    expect(activeConditions(facts({ last_read_at: null })).keys).toEqual([]);
    expect(activeConditions(facts({ last_read_at: NOW - 27 * HOUR_MS, brief_unread_ms: null })).keys).toEqual([]);
  });

  it('names a critical item only after two hours without a brief read since it became critical', () => {
    const item = { id: 'M-7', app: 'fleet', code: 'synthetic_down', since: NOW - CRITICAL_UNREAD_MS, security: false };
    expect(activeConditions(facts({ criticals: [item], last_read_at: item.since - 1 })).keys).toEqual(['critical:M-7']);
    expect(activeConditions(facts({ criticals: [item], last_read_at: item.since + 1 })).keys).toEqual([]);
    expect(activeConditions(facts({ criticals: [{ ...item, since: NOW - CRITICAL_UNREAD_MS + 1 }], last_read_at: null })).keys).toEqual([]);
  });
});

describe('alert mail sending', () => {
  it('sends nothing while nothing holds or without configuration', async () => {
    const { calls, fetcher } = recorder();
    expect((await runAlertMail(CONFIG, facts(), NO_ALERT_MAIL, 'home.example.test', fetcher)).outcome).toBe('quiet');
    expect((await runAlertMail(null, facts({ agent_missing: true }), NO_ALERT_MAIL, 'home.example.test', fetcher)).outcome)
      .toBe('not_configured');
    expect(calls).toEqual([]);
  });

  it('mails every condition once, again only after a day, and forgets a condition that recovered', async () => {
    const { calls, fetcher } = recorder();
    const held = facts({ agent_missing: true, last_read_at: NOW - 30 * HOUR_MS });
    const first = await runAlertMail(CONFIG, held, NO_ALERT_MAIL, 'home.example.test', fetcher);
    expect(first.outcome).toBe('sent');
    expect(first.doc.sent).toEqual({ brief_unread_long: NOW, agent_missing: NOW });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(ALERT_MAIL_URL);
    expect(calls[0]?.body).toMatchObject({ from: CONFIG.from, to: [CONFIG.to], subject: 'Home：有 2 件事没人处理' });
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${CONFIG.key}`);
    const later = { ...held, now: NOW + REMAIL_MS - 1 };
    expect((await runAlertMail(CONFIG, later, first.doc, 'home.example.test', fetcher)).outcome).toBe('quiet');
    const recovered = await runAlertMail(CONFIG, { ...later, agent_missing: false }, first.doc, 'home.example.test', fetcher);
    expect(recovered.doc.sent).toEqual({ brief_unread_long: NOW });
    const back = await runAlertMail(CONFIG, { ...later, now: later.now + 1 }, recovered.doc, 'home.example.test', fetcher);
    expect(back.outcome).toBe('sent');
    expect(calls).toHaveLength(2);
  });

  it('keeps a failed send due and stops after the day attempts', async () => {
    const { calls, fetcher } = recorder(500);
    let doc = NO_ALERT_MAIL;
    const outcomes = [];
    for (let attempt = 0; attempt <= MAILS_PER_DAY; attempt += 1) {
      const result = await runAlertMail(CONFIG, facts({ agent_missing: true, now: NOW + attempt }), doc, null, fetcher);
      outcomes.push(result.outcome);
      doc = result.doc;
    }
    expect(outcomes).toEqual(['send_failed', 'send_failed', 'send_failed', 'daily_cap']);
    expect(calls).toHaveLength(MAILS_PER_DAY);
    expect(doc.sent).toEqual({});
    const refused = await runAlertMail(CONFIG, facts({ agent_missing: true }), NO_ALERT_MAIL, null, recorder(422).fetcher);
    expect(refused.outcome).toBe('send_refused');
  });

  it('shows codes, ids and times only, and security items as a count', () => {
    const message = alertMessage(facts({ last_read_at: NOW - 30 * HOUR_MS, time_zone: 'America/Los_Angeles', criticals: [
      { id: 'M-3', app: 'fleet', code: 'synthetic_down', since: NOW - 3 * HOUR_MS, security: false },
      { id: 'M-4', app: 'links', code: 'synthetic_access_gap', since: NOW - 3 * HOUR_MS, security: true },
    ] }), 'home.example.test');
    expect(message.text).toContain('M-3 fleet/synthetic_down');
    expect(message.text).not.toContain('M-4');
    expect(message.text).not.toContain('synthetic_access_gap');
    expect(message.text).toContain('另有 1 条安全类严重项');
    expect(message.text).toContain('已经 30 小时没被读取');
    expect(message.text).toContain('https://home.example.test/');
  });
});
