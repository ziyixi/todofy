export function todayDate(now = new Date(), timeZone?: string): string {
  if (timeZone) {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    return ['year', 'month', 'day'].map((kind) => parts.find((part) => part.type === kind)?.value).join('-');
  }
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
/** Tasks is in English, whatever the browser's language is. */
export const LOCALE = 'en-US';
export function dateLabel(value: string, today = todayDate()): string {
  if (!value) return '';
  if (value === today) return 'Today';
  const date = new Date(`${value.slice(0, 10)}T12:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString(LOCALE, {
        month: 'short',
        day: 'numeric',
        year: value.slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric',
      });
}
export function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00`);
  date.setDate(date.getDate() + days);
  return todayDate(date);
}
/** This weekend, in the row menu and the date panel: the coming Saturday, or today on one (Mac Vocabulary). */
export function thisWeekend(today: string): string {
  return shiftDate(today, 6 - new Date(`${today}T12:00:00`).getDay());
}
/** Next week, in both: the coming Sunday, never today (Mac Vocabulary). */
export function nextWeek(today: string): string {
  return shiftDate(today, 7 - new Date(`${today}T12:00:00`).getDay());
}
