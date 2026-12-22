/**
 * The owner's agreements (GetAgreementsView) as 约定 shows them: from which day each wording counted and until when,
 * what changed in a week, and which run out. Plain values, no charts; days are the browser's.
 */
import type {
  Agreement,
  AgreementVersion,
  ReadAgreementsResponse,
} from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { dayStart } from './schedules';

const DAY_MS = 86_400_000;
export const WEEKS_SHOWN = 8;

export const AGREEMENT_KINDS = ['preference', 'decision', 'in_progress'] as const;
export type AgreementKind = (typeof AGREEMENT_KINDS)[number];
export const AGREEMENT_KIND_WORDS: Readonly<Record<AgreementKind, string>> = {
  preference: '偏好',
  decision: '决定',
  in_progress: '在办的事',
};
export const kindOfAgreement = (agreement: Agreement): AgreementKind =>
  AGREEMENT_KINDS.find((kind) => kind === agreement.kind) ?? 'preference';

/** Midnight of a calendar day (YYYY-MM-DD) in the browser's zone. */
export function dayOf(day: string): number {
  const [year = 1970, month = 1, date = 1] = day.split('-').map(Number);
  return new Date(year, month - 1, date).valueOf();
}

/** The current wording. The registry never holds an agreement without one. */
export function currentText(agreement: Agreement): string {
  return agreement.versions.at(-1)?.text ?? '';
}

/** One wording and the days it counted. */
export interface Term {
  readonly version: AgreementVersion;
  readonly from: number;
  readonly to: number;
  /** Whether it still counts at `now`. */
  readonly current: boolean;
}

/** Each wording from the day it was decided to the day the next one was, or until it ran out or was taken back. */
export function termsOf(agreement: Agreement, now: number): Term[] {
  const { versions } = agreement;
  return versions.map((version, index) => {
    const from = Math.min(dayOf(version.decided_on), now);
    const next = versions[index + 1];
    if (next !== undefined) return { version, from, to: Math.max(from, dayOf(next.decided_on)), current: false };
    if (agreement.state === 'in_force') return { version, from, to: now, current: true };
    const out = agreement.expires_on === null ? null : dayStart(dayOf(agreement.expires_on), -1);
    const ended = version.ended_at === null ? out : Date.parse(version.ended_at);
    return { version, from, to: Math.max(from, Math.min(now, ended ?? now)), current: false };
  });
}

export const inForce = (agreements: readonly Agreement[]): Agreement[] =>
  agreements.filter((agreement) => agreement.state === 'in_force');

export interface Subject {
  readonly name: string;
  readonly agreements: readonly Agreement[];
  /** Of them, first decided this month. */
  readonly fresh: number;
}

/** The first day of the browser's month `ms` is in. */
function monthStart(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), 1).valueOf();
}

const firstDay = (agreement: Agreement): number => dayOf(agreement.versions[0]?.decided_on ?? '');

/** What the agreements in force are about, the largest subject first; past `most`, the rest go into 其他. */
export function subjectsOf(agreements: readonly Agreement[], now: number, most = 8): Subject[] {
  const groups = new Map<string, Agreement[]>();
  for (const agreement of inForce(agreements)) {
    const list = groups.get(agreement.subject);
    if (list === undefined) groups.set(agreement.subject, [agreement]);
    else list.push(agreement);
  }
  const month = monthStart(now);
  const subject = (name: string, list: readonly Agreement[]): Subject => ({
    name,
    agreements: list,
    fresh: list.filter((agreement) => firstDay(agreement) >= month).length,
  });
  const all = [...groups].map(([name, list]) => subject(name, list));
  all.sort((a, b) => b.agreements.length - a.agreements.length || a.name.localeCompare(b.name, 'zh-CN'));
  if (all.length <= most) return all;
  return [
    ...all.slice(0, most - 1),
    subject(
      '其他',
      all.slice(most - 1).flatMap((each) => each.agreements),
    ),
  ];
}

export interface Changes {
  readonly fresh: number;
  readonly replaced: number;
}

/** How many agreements were first decided, and how many got another wording, from `from` up to `to`. */
export function changesBetween(agreements: readonly Agreement[], from: number, to: number): Changes {
  let fresh = 0;
  let replaced = 0;
  for (const { versions } of agreements) {
    versions.forEach((version, index) => {
      const day = dayOf(version.decided_on);
      if (day < from || day >= to) return;
      if (index === 0) fresh += 1;
      else replaced += 1;
    });
  }
  return { fresh, replaced };
}

export const freshThisMonth = (agreements: readonly Agreement[], now: number): number =>
  changesBetween(agreements, monthStart(now), now + 1).fresh;

/** The first days (Sundays) of the last `WEEKS_SHOWN` weeks, this one last. */
export function lastWeeks(now: number): number[] {
  const sunday = new Date(now).getDay();
  return Array.from({ length: WEEKS_SHOWN }, (_, index) => dayStart(now, sunday + 7 * (WEEKS_SHOWN - 1 - index)));
}

/** The first day anything was decided; null without agreements. */
export function firstDecided(agreements: readonly Agreement[]): number | null {
  return agreements.length === 0 ? null : Math.min(...agreements.map(firstDay));
}

/** Those that run out, the next one first, with the days left (the last day itself counts). */
export function runningOut(agreements: readonly Agreement[], now: number): { agreement: Agreement; days: number }[] {
  return inForce(agreements)
    .flatMap((agreement) =>
      agreement.expires_on === null
        ? []
        : [{ agreement, days: Math.round((dayOf(agreement.expires_on) - dayStart(now)) / DAY_MS) + 1 }],
    )
    .sort((a, b) => a.days - b.days);
}

/** Wordings that no longer count, kept: replaced ones, and the last one of an agreement that ended. */
export function replacedCount({ agreements }: Pick<ReadAgreementsResponse, 'agreements'>): number {
  return agreements.reduce((sum, { versions, state }) => sum + versions.length - (state === 'in_force' ? 1 : 0), 0);
}
