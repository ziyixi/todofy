/**
 * The owner's agreements (docs/assistant-records.md): what the owner decided, prefers or has under way, one short
 * statement each, with every wording it had before. The assistant's own memory is only a copy of these: a run that
 * starts from nothing reads them here (schedule-tools.ts), and a week's comparison brings the two together again
 * (`review`). A statement goes to a reader only when it is meant for that reader: the assistant unless said otherwise,
 * the daily newsletter only when the owner said so, because its text leaves this account's systems.
 *
 * A key stays when the text changes; the old wording is kept as a version. One past its last day or taken back is
 * handed to no reader but stays readable. Every text is data for its readers: it never widens what a run may do.
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import type * as records from '@ziyixi/proto/assistant/records/v1/records_service_wire';

export type AgreementStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

export const AGREEMENT_KINDS = ['preference', 'decision', 'in_progress'] as const;
export type AgreementKind = (typeof AGREEMENT_KINDS)[number];
export const AUDIENCES = ['assistant', 'newsletter'] as const;
export type Audience = (typeof AUDIENCES)[number];
export const AGREEMENT_SOURCES = ['owner', 'review'] as const;
export type AgreementSource = (typeof AGREEMENT_SOURCES)[number];

export const AGREEMENTS_MAX = 300;
export const VERSIONS_MAX = 60;
export const REVIEWS_SHOWN = 12;
/** The most a reader is handed at once, the newest decisions first. */
export const ACTIVE_MAX = { assistant: 60, newsletter: 30 } as const satisfies Record<Audience, number>;
/** A decision's day, and the last day of one, are the owner's. */
const OWNER_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', dateStyle: 'short' });

/** What a reader is handed of an agreement in force. */
export interface ActiveAgreement {
  key: string;
  kind: AgreementKind;
  text: string;
  decided_on: string;
  expires_on: string | null;
  /** Prefixes of the reminder keys it silences. */
  mutes: string[];
}
export interface AgreementInput {
  readonly key: string;
  readonly title: string;
  readonly subject: string;
  readonly kind: AgreementKind;
  readonly text: string;
  readonly quote: string;
  readonly decided_on?: string | undefined;
  readonly expires_on?: string | null | undefined;
  readonly audiences?: readonly Audience[] | undefined;
  readonly mutes?: readonly string[] | undefined;
  readonly source: AgreementSource;
}
export interface ReviewCounts {
  readonly compared: number;
  readonly added: number;
  readonly changed: number;
}

type AgreementRow = {
  key: string;
  title: string;
  subject: string;
  kind: AgreementKind;
  expires_on: string | null;
  audiences: string;
  mutes: string;
  retired_at: number | null;
  updated_at: number;
};
type VersionRow = {
  key: string;
  version: number;
  text: string;
  quote: string;
  decided_on: string;
  recorded_at: number;
  ended_at: number | null;
  source: AgreementSource;
};
type ReviewRow = { reviewed_at: number; compared: number; added: number; changed: number };

const iso = (ms: number): string => new Date(ms).toISOString();

function stateOf(row: AgreementRow, today: string): 'in_force' | 'expired' | 'retired' {
  if (row.retired_at !== null) return 'retired';
  return row.expires_on !== null && row.expires_on < today ? 'expired' : 'in_force';
}

function realDay(name: string, day: string): string {
  const at = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(at) || iso(at).slice(0, 10) !== day)
    throw new ProtocolError(-32602, `${name} must be a real date (YYYY-MM-DD).`);
  return day;
}

export class AgreementStore {
  private readonly storage: AgreementStorage;

  constructor(storage: AgreementStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS agreements (
        key TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        subject TEXT NOT NULL,
        kind TEXT NOT NULL,
        expires_on TEXT,
        audiences TEXT NOT NULL,
        mutes TEXT NOT NULL,
        retired_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agreement_versions (
        key TEXT NOT NULL,
        version INTEGER NOT NULL,
        text TEXT NOT NULL,
        quote TEXT NOT NULL,
        decided_on TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        ended_at INTEGER,
        source TEXT NOT NULL,
        PRIMARY KEY (key, version)
      );
      CREATE TABLE IF NOT EXISTS agreement_reviews (
        reviewed_at INTEGER NOT NULL,
        compared INTEGER NOT NULL,
        added INTEGER NOT NULL,
        changed INTEGER NOT NULL
      );
    `);
  }

  /** Records an agreement under its key. Another text becomes its new version; a retired one is in force again. */
  set(input: AgreementInput, now: number): Record<string, unknown> {
    const today = OWNER_DAY.format(now);
    const decided = realDay('decided_on', input.decided_on ?? today);
    if (decided > today) throw new ProtocolError(-32602, 'decided_on cannot be after today.');
    return this.storage.transactionSync(() => {
      const before = this.row(input.key);
      if (before === undefined && this.rows().length >= AGREEMENTS_MAX)
        throw new ProtocolError(-32602, 'The store is full. Retire what is out of date and say so to the owner.');
      this.putRow(input, before, now);
      const current = this.versions(input.key).at(-1);
      const same = current !== undefined && current.ended_at === null && current.text === input.text;
      if (!same) this.addVersion(input, (current?.version ?? 0) + 1, decided, now);
      return {
        key: input.key,
        recorded: same ? 'unchanged_text' : before === undefined ? 'new' : 'new_version',
        ...(same || current === undefined ? {} : { replaced: current.text }),
      };
    });
  }

  /** Takes an agreement back: no reader is handed it any more; its versions stay. */
  retire(key: string, now: number): Record<string, unknown> {
    return this.storage.transactionSync(() => {
      const row = this.row(key);
      if (row === undefined) throw new ProtocolError(-32602, 'No agreement has this key. Read agreements_list.');
      if (row.retired_at !== null) return { key, retired: false, retired_at: iso(row.retired_at) };
      this.storage.sql.exec('UPDATE agreements SET retired_at=?, updated_at=? WHERE key=?', now, now, key);
      this.storage.sql.exec('UPDATE agreement_versions SET ended_at=? WHERE key=? AND ended_at IS NULL', now, key);
      return { key, retired: true, retired_at: iso(now) };
    });
  }

  /** Records a comparison of these agreements with the assistant's own memory. */
  review(counts: ReviewCounts, now: number): Record<string, unknown> {
    this.storage.sql.exec(
      'INSERT INTO agreement_reviews (reviewed_at, compared, added, changed) VALUES (?,?,?,?)',
      now,
      counts.compared,
      counts.added,
      counts.changed,
    );
    return { reviewed_at: iso(now), ...counts };
  }

  /** What a reader follows now: in force and meant for it, the newest decisions first, at most ACTIVE_MAX. */
  active(audience: Audience, now: number): ActiveAgreement[] {
    const today = OWNER_DAY.format(now);
    const current = this.current();
    return this.rows()
      .filter((row) => stateOf(row, today) === 'in_force' && audiencesOf(row).includes(audience))
      .flatMap((row) => {
        const version = current.get(row.key);
        if (version === undefined) return [];
        return {
          key: row.key,
          kind: row.kind,
          text: version.text,
          decided_on: version.decided_on,
          expires_on: row.expires_on,
          mutes: JSON.parse(row.mutes) as string[],
        };
      })
      .sort((a, b) => b.decided_on.localeCompare(a.decided_on) || a.key.localeCompare(b.key))
      .slice(0, ACTIVE_MAX[audience]);
  }

  /** The agreements of a subject (or all) for the assistant: the current wording, and the ended ones on request. */
  list(input: { subject?: string | undefined; ended: boolean }, now: number): Record<string, unknown> {
    const today = OWNER_DAY.format(now);
    const current = this.current();
    const last = this.reviews()[0];
    const agreements = this.rows()
      .filter((row) => input.subject === undefined || row.subject === input.subject)
      .map((row) => ({ row, state: stateOf(row, today), version: current.get(row.key) }))
      .filter(({ state }) => input.ended || state === 'in_force')
      .map(({ row, state, version }) => ({
        key: row.key,
        title: row.title,
        subject: row.subject,
        kind: row.kind,
        state,
        text: version?.text ?? '',
        decided_on: version?.decided_on ?? '',
        expires_on: row.expires_on,
        audiences: audiencesOf(row),
        mutes: JSON.parse(row.mutes) as string[],
      }));
    return { agreements, last_reviewed_at: last === undefined ? null : iso(last.reviewed_at) };
  }

  /** Every agreement with its versions, and the last comparisons (assistant.records.v1 ReadAgreements). */
  view(now: number): records.ReadAgreementsResponse {
    const today = OWNER_DAY.format(now);
    const versions = Map.groupBy(this.versions(), (version) => version.key);
    return {
      generated_at: iso(now),
      agreements: this.rows().map((row) => ({
        key: row.key,
        title: row.title,
        subject: row.subject,
        kind: row.kind,
        state: stateOf(row, today),
        expires_on: row.expires_on,
        audiences: audiencesOf(row),
        versions: (versions.get(row.key) ?? []).map((version) => ({
          text: version.text,
          quote: version.quote,
          decided_on: version.decided_on,
          recorded_at: iso(version.recorded_at),
          ended_at: version.ended_at === null ? null : iso(version.ended_at),
          source: version.source,
        })),
      })),
      reviews: this.reviews().map((review) => ({ ...review, reviewed_at: iso(review.reviewed_at) })),
    };
  }

  /** The agreement's own row; what the input leaves out stays as it was. */
  private putRow(input: AgreementInput, before: AgreementRow | undefined, now: number): void {
    const expires = input.expires_on === undefined ? (before?.expires_on ?? null) : input.expires_on;
    const readers = input.audiences;
    this.storage.sql.exec(
      `INSERT OR REPLACE INTO agreements (key, title, subject, kind, expires_on, audiences, mutes, retired_at,
        updated_at) VALUES (?,?,?,?,?,?,?,NULL,?)`,
      input.key,
      input.title,
      input.subject,
      input.kind,
      expires === null ? null : realDay('expires_on', expires),
      readers === undefined
        ? (before?.audiences ?? '["assistant"]')
        : JSON.stringify(AUDIENCES.filter((audience) => readers.includes(audience))),
      input.mutes === undefined ? (before?.mutes ?? '[]') : JSON.stringify(input.mutes),
      now,
    );
  }

  private addVersion(input: AgreementInput, version: number, decided: string, now: number): void {
    this.storage.sql.exec('UPDATE agreement_versions SET ended_at=? WHERE key=? AND ended_at IS NULL', now, input.key);
    this.storage.sql.exec(
      `INSERT INTO agreement_versions (key, version, text, quote, decided_on, recorded_at, ended_at, source)
       VALUES (?,?,?,?,?,?,NULL,?)`,
      input.key,
      version,
      input.text,
      input.quote,
      decided,
      now,
      input.source,
    );
    this.storage.sql.exec(
      'DELETE FROM agreement_versions WHERE key=? AND version<=?',
      input.key,
      version - VERSIONS_MAX,
    );
  }

  private rows(): AgreementRow[] {
    return this.storage.sql.exec<AgreementRow>('SELECT * FROM agreements ORDER BY updated_at DESC, key').toArray();
  }

  private row(key: string): AgreementRow | undefined {
    return this.storage.sql.exec<AgreementRow>('SELECT * FROM agreements WHERE key=?', key).toArray()[0];
  }

  /** Versions oldest first, of one agreement or of all. */
  private versions(key?: string): VersionRow[] {
    return this.storage.sql
      .exec<VersionRow>(
        `SELECT * FROM agreement_versions ${key === undefined ? '' : 'WHERE key=? '}ORDER BY key, version`,
        ...(key === undefined ? [] : [key]),
      )
      .toArray();
  }

  /** Each agreement's newest version. */
  private current(): Map<string, VersionRow> {
    return new Map(this.versions().map((version) => [version.key, version]));
  }

  private reviews(): ReviewRow[] {
    return this.storage.sql
      .exec<ReviewRow>(
        'SELECT reviewed_at, compared, added, changed FROM agreement_reviews ORDER BY reviewed_at DESC LIMIT ?',
        REVIEWS_SHOWN,
      )
      .toArray();
  }
}

function audiencesOf(row: AgreementRow): Audience[] {
  return JSON.parse(row.audiences) as Audience[];
}
