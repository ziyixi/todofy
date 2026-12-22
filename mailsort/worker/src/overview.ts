/**
 * The suite's overview (proto/mailsort/ui/v2/overview.proto): the last four weeks of decided mail counted per hour of
 * arrival, who wrote most, and the mails behind one part of it. Read from the decisions and the ledger only, in one
 * indexed range of `decided_at` (a mail is decided after it came, so the range holds every mail that came in it);
 * nothing is stored. The browser adds the hours up into its own days.
 */
import {
  type InspectMailRequest,
  type InspectMailResponse,
  InspectMailResponseSchema,
  type SummarizeMailResponse,
  SummarizeMailResponseSchema,
} from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import {
  MailLetterSchema,
  MailPlace,
  type MailSender,
  MailSenderSchema,
  type MailSeries,
  MailSeriesSchema,
} from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import { ClassificationProvider } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { CLASSIFICATION_PROVIDERS } from './api-settings.ts';
import { DAY, HOUR, LABEL_ID_PATTERN } from './limits.ts';
import { labelRef } from './model.ts';
import type { NeighbourCounts } from './neighbours.ts';
import { bad } from './reasons.ts';
import type { Store } from './store.ts';

/** 28 local days fit in 29 whole ones, whatever the time zone. */
const SPAN_MS = 29 * DAY;
/** At most this many counters: an hour of mail has a few (tier, decider and place). */
const COUNTERS_MAX = 5_000;
const TOP_SENDERS = 8;
const SENDERS_BEHIND = 6;
const LETTERS_BEHIND = 30;
const SENDER_KEY = /^[0-9a-f]{16}$/;

/**
 * Every decided mail that came in a span, with its tier (the owner's correction first, a merged label as its target;
 * '' without one) and its place (MailPlace's numbers: Spam it stayed in, archived by the newest write that stands, else
 * the inbox). Parameters: the span's start twice, then its end.
 */
const DECIDED = `WITH graded AS (
  SELECT d.message_id, d.received_at, d.decider, d.sender_hash, d.sender, d.subject, d.model_reason, d.unsure_reason,
    CASE WHEN d.verdict = 'corrected' THEN d.verdict_label ELSE d.label_id END AS given
  FROM decisions d WHERE d.decided_at >= ? AND d.received_at >= ? AND d.received_at < ? AND d.outcome != 'skipped'
), decided AS (
  SELECT g.*, coalesce(a.target_id, g.given, '') AS tier,
    CASE WHEN g.unsure_reason = 'spam_kept' THEN 3
      WHEN (SELECT l.archived FROM ledger l WHERE l.message_id = g.message_id AND l.state IN ('applied', 'undo_intended')
        ORDER BY l.id DESC LIMIT 1) = 1 THEN 2
      ELSE 1 END AS place
  FROM graded g LEFT JOIN label_aliases a ON a.source_id = g.given)`;

const ALL = `${DECIDED}, matches AS (SELECT * FROM decided)`;

type Counter = { tier: string; decider: string; place: MailPlace; hour: number; n: number };
type SenderCount = { key: string; n: number };
type LetterRow = {
  received_at: number;
  sender: string | null;
  subject: string | null;
  model_reason: string | null;
  tier: string;
  place: MailPlace;
};

function deciderOf(decider: string): ClassificationProvider {
  return Object.hasOwn(CLASSIFICATION_PROVIDERS, decider)
    ? CLASSIFICATION_PROVIDERS[decider as keyof typeof CLASSIFICATION_PROVIDERS]
    : ClassificationProvider.UNSPECIFIED;
}

/** The name on the sender's newest mail that still has its text (kept with it for 14 days). */
function senderName(store: Store, key: string): string {
  return (
    store.one<{ sender: string }>(
      `SELECT sender FROM decisions WHERE sender_hash = ? AND dmarc IN (0, 1) AND sender IS NOT NULL AND sender != ''
       ORDER BY decided_at DESC LIMIT 1`,
      key,
    )?.sender ?? ''
  );
}

/** Who wrote most among the rows of `matches`, the last table `cte` names; `only` narrows the senders, not their mails. */
function topSenders(
  store: Store,
  cte: string,
  params: readonly (string | number | null)[],
  limit: number,
  only = '',
): MailSender[] {
  return store
    .all<SenderCount>(
      `${cte} SELECT sender_hash AS key, count(*) AS n FROM matches WHERE sender_hash IS NOT NULL
       GROUP BY sender_hash ${only} ORDER BY n DESC, key LIMIT ?`,
      ...params,
      limit,
    )
    .map(({ key, n }) => create(MailSenderSchema, { key, displayName: senderName(store, key), mailCount: n }));
}

/** The counters as series: one per tier, decider and place, its hours ascending (the query's order). */
function seriesOf(counters: readonly Counter[]): MailSeries[] {
  const series = new Map<string, { of: Counter; hourOffsets: number[]; mailCounts: number[] }>();
  for (const counter of counters) {
    const key = `${counter.tier}:${counter.decider}:${String(counter.place)}`;
    const entry = series.get(key) ?? { of: counter, hourOffsets: [], mailCounts: [] };
    series.set(key, entry);
    entry.hourOffsets.push(counter.hour);
    entry.mailCounts.push(counter.n);
  }
  return [...series.values()].map(({ of, hourOffsets, mailCounts }) =>
    create(MailSeriesSchema, {
      label: labelRef(of.tier),
      decider: deciderOf(of.decider),
      place: of.place,
      hourOffsets,
      mailCounts,
    }),
  );
}

/** The first hour counted, and the whole span as `DECIDED` takes it. */
function wholeSpan(now: number) {
  const start = Math.floor(now / HOUR) * HOUR - SPAN_MS;
  return { start, span: [start, start, now + DAY] as const };
}

/** The rows of `matches`, the last table `cte` names, counted per hour since `start`. */
function countHours(store: Store, cte: string, params: readonly (string | number | null)[], start: number) {
  return seriesOf(
    store.all<Counter>(
      `${cte} SELECT tier, decider, place, CAST((received_at - ?) / ? AS INTEGER) AS hour, count(*) AS n FROM matches
       GROUP BY tier, decider, place, hour ORDER BY tier, decider, place, hour LIMIT ?`,
      ...params,
      start,
      HOUR,
      COUNTERS_MAX,
    ),
  );
}

/**
 * The mail that still waits for the model, and how much of it came since `dayStart`. The owner's unread batch
 * (unread.ts) waits in the same queue, but it is old mail with a progress of its own.
 */
function waiting(store: Store, dayStart: number): { waitingCount: number; waitingTodayCount: number } {
  const counted = store.one<{ n: number; today: number }>(
    `SELECT count(*) AS n, coalesce(sum(p.added_at >= ?), 0) AS today FROM pending p WHERE NOT EXISTS (
       SELECT 1 FROM unread_batch b WHERE b.message_id = p.message_id AND b.state = 'pending' AND b.ledger_id IS NULL)`,
    dayStart,
  );
  return { waitingCount: counted?.n ?? 0, waitingTodayCount: counted?.today ?? 0 };
}

/** The caller's local days, as SummarizeMail names them. */
export interface SummaryDays {
  /** Midnight of today. */
  readonly dayStart: number;
  /** Midnight of the first of the 28 days, where the window behind a sender (InspectMail) begins too. */
  readonly sendersStart: number;
}

/** SummarizeMail: the weeks as counted here, and today's counts of the neighbours that answered (neighbours.ts). */
export function mailSummary(
  store: Store,
  now: number,
  { dayStart, sendersStart }: SummaryDays,
  neighbours: NeighbourCounts = {},
): SummarizeMailResponse {
  const { start, span } = wholeSpan(now);
  const newest = store.one<{ decided_at: number }>(
    `SELECT decided_at FROM decisions WHERE decided_at >= ? AND outcome != 'skipped' ORDER BY decided_at DESC LIMIT 1`,
    start,
  );
  return create(SummarizeMailResponseSchema, {
    startTime: timestampFromMs(start),
    series: countHours(store, ALL, span, start),
    // Counted as the window counts them; who only ever wrote to Spam is not somebody to name.
    senders: topSenders(store, ALL, [sendersStart, sendersStart, now + DAY], TOP_SENDERS, 'HAVING min(place) != 3'),
    ...waiting(store, dayStart),
    ...(newest === undefined ? {} : { decideTime: timestampFromMs(newest.decided_at) }),
    ...neighbours,
  });
}

/** What InspectMail restricts besides the span: the tier, the place and the sender, null where it does not. */
function restrictions({ label, unlabeled, place, sender }: InspectMailRequest): readonly (string | number | null)[] {
  if (unlabeled && label !== '') bad('either a label or none');
  const none = unlabeled ? '' : null;
  const tier = label === '' ? none : (/^labels\/(.*)$/.exec(label)?.[1] ?? '');
  if (label !== '' && !LABEL_ID_PATTERN.test(tier ?? '')) bad('not a labels name');
  if (sender !== '' && !SENDER_KEY.test(sender)) bad('not a sender key');
  return [tier, place === MailPlace.UNSPECIFIED ? null : place, sender === '' ? null : sender];
}

const MATCHES = `${DECIDED}, matches AS (SELECT * FROM decided
  WHERE tier = coalesce(?, tier) AND place = coalesce(?, place) AND sender_hash IS coalesce(?, sender_hash))`;

/** InspectMail: the newest mails that match, how many there are, their senders, and the weeks they stand in. */
export function inspectMail(store: Store, request: InspectMailRequest, now: number): InspectMailResponse {
  const { start, span } = wholeSpan(now);
  if (request.startTime === undefined || request.endTime === undefined) bad('start_time and end_time are required');
  const [from, to] = [timestampMs(request.startTime), timestampMs(request.endTime)];
  if (from >= to || from < start) bad('the span is empty or starts too long ago');
  const only = restrictions(request);
  const asked = [from, from, to, ...only];
  const letters = store.all<LetterRow>(
    `${MATCHES} SELECT received_at, sender, subject, model_reason, tier, place FROM matches ORDER BY received_at DESC LIMIT ?`,
    ...asked,
    LETTERS_BEHIND,
  );
  return create(InspectMailResponseSchema, {
    letters: letters.map((row) =>
      create(MailLetterSchema, {
        sender: row.sender ?? '',
        subject: row.subject ?? '',
        reason: row.model_reason ?? '',
        receiveTime: timestampFromMs(row.received_at),
        label: labelRef(row.tier),
        place: row.place,
      }),
    ),
    totalCount: store.count(`${MATCHES} SELECT count(*) AS n FROM matches`, ...asked),
    senders: topSenders(store, MATCHES, asked, SENDERS_BEHIND),
    series: countHours(store, MATCHES, [...span, ...only], start),
    seriesStartTime: timestampFromMs(start),
  });
}
