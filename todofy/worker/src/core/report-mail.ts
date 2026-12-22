/**
 * The mails a daily recommendation reads: each one numbered, with the day it arrived, so that the model can place
 * "Friday" on a date and name the mails an item comes from. The code then reads an item's age and mail IDs from its
 * own list, never from the model's words.
 */

const SEPARATOR = `${'='.repeat(25)}\n`;

/** Where the owner lives: a mail's day, a deadline and an appointment are all read in this zone. */
export const OWNER_TIME_ZONE = 'America/Los_Angeles';

const DAY_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: OWNER_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const WEEKDAY_FORMAT = new Intl.DateTimeFormat('zh-CN', { timeZone: OWNER_TIME_ZONE, weekday: 'short' });

export interface ReportMail {
  readonly event_id: string;
  readonly summary: string;
  /** When Todofy received the mail, in Unix seconds. */
  readonly created_at: number;
  /** Whole days before the report that was: 0 inside the 24-hour window. */
  readonly age_days: number;
}

/** A moment's day and weekday where the owner lives: "2026-12-16 周三". */
export function ownerDay(timestampSeconds: number): string {
  const at = new Date(timestampSeconds * 1000);
  return `${DAY_FORMAT.format(at)} ${WEEKDAY_FORMAT.format(at)}`;
}

/** The summary's model input: each cached summary between separator lines. */
export function summaryInput(mails: readonly ReportMail[]): string {
  return SEPARATOR + mails.map((mail) => `${mail.summary}\n${SEPARATOR}`).join('');
}

/** The recommendation's model input: today's date, then each mail as "#N [day 收到] summary" between separators. */
export function recommendInput(mails: readonly ReportMail[], now: number): string {
  let out = `今天是 ${ownerDay(now)}。\n${SEPARATOR}`;
  mails.forEach((mail, index) => {
    const age = mail.age_days > 0 ? `，${String(mail.age_days)} 天前` : '';
    out += `#${String(index + 1)} [${ownerDay(mail.created_at)} 收到${age}] ${mail.summary}\n${SEPARATOR}`;
  });
  return out;
}
