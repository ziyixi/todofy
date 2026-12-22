/** Money and times as the page writes them. Amounts are US cents; the page rounds to whole dollars but for one payment. */

const whole = (cents: number) => Math.round(Math.abs(cents) / 100).toLocaleString('en-US');

/** $1,234, or −$1,234. */
export function usd(cents: number): string {
  const amount = whole(cents);
  return `${cents < 0 && amount !== '0' ? '−' : ''}$${amount}`;
}

/** +$1,234 or −$1,234, for a change. */
export function change(cents: number): string {
  const amount = whole(cents);
  if (amount === '0') return '$0';
  return `${cents < 0 ? '−' : '+'}$${amount}`;
}

/** $12.34, for one payment. */
export function exact(cents: number): string {
  const amount = (Math.abs(cents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${cents < 0 ? '−' : ''}$${amount}`;
}

/** 38% */
export function percent(part: number, of: number): string {
  return of === 0 ? '0%' : `${Math.round((part / of) * 100)}%`;
}

/** 多 $120 or 少 $45. */
export function moreOrLess(cents: number): string {
  return `${cents < 0 ? '少' : '多'} ${usd(Math.abs(cents))}`;
}

const two = (value: number) => String(value).padStart(2, '0');

/** 今天 08:21, 昨天 08:21 or 12/20 08:21, by the reader's clock. */
export function when(time: Date, now: Date): string {
  const clock = `${two(time.getHours())}:${two(time.getMinutes())}`;
  const midnight = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(time)) / 86_400_000);
  if (days === 0) return `今天 ${clock}`;
  if (days === 1) return `昨天 ${clock}`;
  return `${time.getMonth() + 1}/${time.getDate()} ${clock}`;
}

/** 12/21 for 2026-12-21. */
export function shortDay(day: string): string {
  return `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
}

/** 2025/12/21 for 2025-12-21. */
export function longDay(day: string): string {
  return `${day.slice(0, 4)}/${shortDay(day)}`;
}
