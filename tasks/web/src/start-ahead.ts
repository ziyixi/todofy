// feature: task.field.start-ahead
/**
 * The start window of a task with a deadline (StartAhead in the Mac app; tasks/parity/fixtures/start-ahead.json pins
 * both): the task keeps whole days (`leadDays`), the field shows them as a number in days or weeks. The details open
 * in weeks when the days are whole weeks; after that the unit changes only when picked, and picking it keeps the
 * number (3 days become 3 weeks).
 */
export const START_AHEAD_MAX_DAYS = 365;

export type StartAheadUnit = 'days' | 'weeks';

export interface StartAhead {
  days: number;
  unit: StartAheadUnit;
}

/** The field as the details open on saved days. */
export function openStartAhead(days: number): StartAhead {
  return { days, unit: days > 0 && days % 7 === 0 ? 'weeks' : 'days' };
}

/** The number in the box, in the shown unit (0 shows an empty box). */
export function startAheadAmount({ days, unit }: StartAhead): number {
  return unit === 'weeks' ? Math.floor(days / 7) : days;
}

/** A number typed in the box, in the shown unit; a fraction or anything else that is not a count drops. */
export function typeStartAhead(field: StartAhead, amount: number): StartAhead {
  const whole = Number.isFinite(amount) ? Math.max(0, Math.trunc(amount)) : 0;
  return { ...field, days: Math.min(START_AHEAD_MAX_DAYS, whole * (field.unit === 'weeks' ? 7 : 1)) };
}

/** A unit picked: the number stays and the days follow it. */
export function pickStartAheadUnit(field: StartAhead, unit: StartAheadUnit): StartAhead {
  return typeStartAhead({ ...field, unit }, startAheadAmount(field));
}
