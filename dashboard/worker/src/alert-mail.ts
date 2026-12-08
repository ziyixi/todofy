/**
 * The owner's fallback mail (docs/design.md §5.6). Duet is the only reader of the brief, so nothing tells the owner
 * when it stops reading. Each tick checks three conditions and, when one is new, sends one short mail through Resend
 * to the owner's own address (ACCESS_OWNER):
 *
 * - `brief_unread_long`: the brief was last read longer ago than the ops policy's unread threshold (brief.ts judges the
 *   same reason the same way; without a policy, or before the first read, it is not judged);
 * - `agent_missing`: the agent missed the policy's number of rounds in a row (guardrails/conditions.ts);
 * - `critical_unread`: an open critical item (not the self-test, not an operation's expected signal) became critical
 *   CRITICAL_UNREAD_MS ago or more and no brief was read since.
 *
 * Each condition (each item for the third) is mailed at most once per REMAIL_MS while it holds, one mail carries every
 * condition that holds, and at most MAILS_PER_DAY attempts are made per UTC day. Only ALERT_MAIL_API_KEY (a Resend key
 * that can only send) and ALERT_MAIL_FROM (an address on a domain verified in Resend) enable it; without them Home
 * sends nothing (`not_configured`). The mail holds codes, item ids, counts and times only, never evidence text, and an
 * item of the security class appears only as a count, as in the brief.
 */
import { DAY_MS, HOUR_MS, utcDay } from './time.ts';

export const ALERT_MAIL_URL = 'https://api.resend.com/emails';
export const ALERT_MAIL_TIMEOUT_MS = 10_000;
export const CRITICAL_UNREAD_MS = 2 * HOUR_MS;
export const REMAIL_MS = DAY_MS;
export const MAILS_PER_DAY = 3;
/** Critical items named in one mail; the rest are counted. */
export const MAIL_ITEMS_MAX = 10;

const API_KEY = /^re_[A-Za-z0-9_]{8,200}$/;
// `addr@domain` or `Name <addr@domain>`: printable ASCII, no line breaks, as a header value must be.
const FROM = /^(?:[\x20-\x7e]{0,64} ?<)?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/;
const TO = /^[^\s<>@,]+@[^\s<>@,]+\.[^\s<>@,]+$/;

export interface AlertMailEnv {
  readonly ALERT_MAIL_API_KEY?: string;
  readonly ALERT_MAIL_FROM?: string;
  readonly ACCESS_OWNER?: string;
}

export interface AlertMailConfig {
  readonly key: string;
  readonly from: string;
  readonly to: string;
}

/** The sender, or null when any of the three values is missing or malformed. */
export function alertMailConfig(env: AlertMailEnv): AlertMailConfig | null {
  const key = (env.ALERT_MAIL_API_KEY ?? '').trim();
  const from = (env.ALERT_MAIL_FROM ?? '').trim();
  const to = (env.ACCESS_OWNER ?? '').trim();
  return API_KEY.test(key) && FROM.test(from) && from.length <= 200 && TO.test(to) ? { key, from, to } : null;
}

/** An open critical item as the mail sees it. */
export interface CriticalFact {
  readonly id: string;
  readonly app: string;
  readonly code: string;
  /** When it opened or became critical, whichever is later. */
  readonly since: number;
  readonly security: boolean;
}

export interface AlertFacts {
  readonly now: number;
  readonly last_read_at: number | null;
  /** The policy's unread threshold; null: not judged. */
  readonly brief_unread_ms: number | null;
  readonly agent_missing: boolean;
  readonly criticals: readonly CriticalFact[];
  /** The ops policy's time zone for the times in the mail; null: UTC. */
  readonly time_zone: string | null;
}

export type AlertOutcome = 'sent' | 'quiet' | 'not_configured' | 'daily_cap' | 'send_failed' | 'send_refused' | 'send_timeout';

/** Home's record of its mails (HomeState document `alert_mail`). */
export interface AlertMailDoc {
  /** Condition key (`brief_unread_long`, `agent_missing`, `critical:M-<n>`) -> when a mail last named it. */
  readonly sent: Readonly<Record<string, number>>;
  readonly day: string;
  readonly attempts: number;
  readonly last: { readonly at: number; readonly outcome: AlertOutcome } | null;
}

export const NO_ALERT_MAIL: AlertMailDoc = { sent: {}, day: '', attempts: 0, last: null };

/** The conditions that hold at `facts.now`, by key. */
export function activeConditions(facts: AlertFacts): { keys: string[]; unread: boolean; missing: boolean; criticals: CriticalFact[] } {
  const unread = facts.brief_unread_ms !== null && facts.last_read_at !== null && facts.now - facts.last_read_at > facts.brief_unread_ms;
  const criticals = facts.criticals.filter((item) => facts.now - item.since >= CRITICAL_UNREAD_MS
    && (facts.last_read_at === null || facts.last_read_at < item.since));
  const keys = [...(unread ? ['brief_unread_long'] : []), ...(facts.agent_missing ? ['agent_missing'] : []),
    ...criticals.map((item) => `critical:${item.id}`)];
  return { keys, unread, missing: facts.agent_missing, criticals };
}

/** The keys that hold and were not mailed within REMAIL_MS. */
export function dueKeys(keys: readonly string[], doc: AlertMailDoc, now: number): string[] {
  return keys.filter((key) => { const at = doc.sent[key]; return at === undefined || now - at >= REMAIL_MS; });
}

function clock(ms: number, zone: string | null): string {
  const text = new Intl.DateTimeFormat('zh-CN', { timeZone: zone ?? 'UTC', month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', hour12: false }).format(ms);
  return zone === null ? `${text} UTC` : text;
}

/** The mail's subject and plain text. */
export function alertMessage(facts: AlertFacts, host: string | null): { subject: string; text: string } {
  const { unread, missing, criticals } = activeConditions(facts);
  const lines: string[] = [];
  if (unread && facts.last_read_at !== null) {
    const hours = Math.floor((facts.now - facts.last_read_at) / HOUR_MS);
    lines.push(`- 运维汇报已经 ${String(hours)} 小时没被读取（上次 ${clock(facts.last_read_at, facts.time_zone)}）。`);
  }
  if (missing) lines.push('- Duet 的运维轮没有按时运行（agent_missing）。');
  const named = criticals.filter((item) => !item.security).sort((a, b) => a.since - b.since);
  const hidden = criticals.length - named.length;
  for (const item of named.slice(0, MAIL_ITEMS_MAX)) {
    lines.push(`- 严重项 ${item.id} ${item.app}/${item.code}：${clock(item.since, facts.time_zone)} 起，之后没有汇报被读取。`);
  }
  if (named.length > MAIL_ITEMS_MAX) lines.push(`- 另有 ${String(named.length - MAIL_ITEMS_MAX)} 条严重项没人看。`);
  if (hidden > 0) lines.push(`- 另有 ${String(hidden)} 条安全类严重项没人看，详情只在 Home 里。`);
  const subject = lines.length > 1 ? `Home：有 ${String(lines.length)} 件事没人处理`
    : unread ? 'Home：运维汇报很久没人读了'
      : missing ? 'Home：Duet 的运维轮没有按时运行'
        : 'Home：有严重项 2 小时没人看';
  const text = [
    'Duet 是 Home 唯一的读者，下面这些它没有处理：',
    '',
    ...lines,
    '',
    ...(host === null ? [] : [`打开 Home：https://${host}/`, '']),
    `同一件事 24 小时内最多提醒一次，每天最多 ${String(MAILS_PER_DAY)} 封。`,
  ].join('\n');
  return { subject, text };
}

export type MailFetch = (url: string, init: RequestInit) => Promise<Response>;

/** One send: `sent`, or a code (never the provider's text). */
export async function sendAlertMail(config: AlertMailConfig, message: { subject: string; text: string }, idempotencyKey: string,
  fetcher: MailFetch): Promise<AlertOutcome> {
  try {
    const response = await fetcher(ALERT_MAIL_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.key}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify({ from: config.from, to: [config.to], subject: message.subject, text: message.text }),
      signal: AbortSignal.timeout(ALERT_MAIL_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (response.ok) return 'sent';
    return response.status >= 400 && response.status < 500 && response.status !== 429 ? 'send_refused' : 'send_failed';
  } catch (error) {
    return error instanceof DOMException && error.name === 'TimeoutError' ? 'send_timeout' : 'send_failed';
  }
}

/**
 * One tick's decision and send: the new document and the outcome. A sent mail marks every condition that holds as
 * mailed; a failed one marks none (the next tick tries again, within the daily attempts). Keys that no longer hold
 * are forgotten, so a condition that recovers and comes back is mailed again.
 */
export async function runAlertMail(config: AlertMailConfig | null, facts: AlertFacts, doc: AlertMailDoc, host: string | null,
  fetcher: MailFetch): Promise<{ doc: AlertMailDoc; outcome: AlertOutcome }> {
  const { keys } = activeConditions(facts);
  const kept = Object.fromEntries(Object.entries(doc.sent).filter(([key]) => keys.includes(key)));
  // Unchanged unless a key was forgotten, so a quiet tick writes nothing.
  const base: AlertMailDoc = Object.keys(kept).length === Object.keys(doc.sent).length ? doc : { ...doc, sent: kept };
  const day = utcDay(facts.now);
  const attempts = doc.day === day ? doc.attempts : 0;
  if (dueKeys(keys, base, facts.now).length === 0) return { doc: base, outcome: 'quiet' };
  if (config === null) return { doc: base, outcome: 'not_configured' };
  if (attempts >= MAILS_PER_DAY) return { doc: base, outcome: 'daily_cap' };
  const outcome = await sendAlertMail(config, alertMessage(facts, host), `home-alert-${day}-${String(attempts + 1)}`, fetcher);
  const sent = outcome === 'sent' ? { ...kept, ...Object.fromEntries(keys.map((key) => [key, facts.now])) } : kept;
  return { doc: { sent, day, attempts: attempts + 1, last: { at: facts.now, outcome } }, outcome };
}
