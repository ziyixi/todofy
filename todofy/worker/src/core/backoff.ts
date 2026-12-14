/**
 * Retry timing: durable row backoff, an upstream Retry-After bound and time budgets.
 * All values are seconds.
 */
import { Code } from './vocab.ts';

export const MINUTE = 60;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const BACKOFF_BASE = MINUTE;
export const BACKOFF_MAX_EXPONENT = 8; // caps the delay at 256 minutes
export const SUMMARY_GIVE_UP_ATTEMPTS = 12;
export const SUMMARY_RETRY_WINDOW = 7 * DAY;
export const MAX_RETRY_AFTER = DAY;
export const SUMMARY_CRASH_LIMIT = 3;
export const WATCHDOG = 7 * MINUTE;

export const GEMINI_STEP_BUDGET = 180;
export const REPORT_ON_DEMAND_BUDGET = 180;

const TRANSIENT_SUMMARY_CODES: ReadonlySet<string> = new Set([Code.SUMMARY_FAILED, Code.LLM_QUOTA]);

/** Delay after a row's `attempts` earlier failures: base * 2^n, n capped at 8. */
export function retryDelay(attempts: number, base = BACKOFF_BASE): number {
  return base * 2 ** Math.min(Math.max(attempts, 0), BACKOFF_MAX_EXPONENT);
}

/** Durable delay that also honours an upstream Retry-After, bounded to a day. */
export function postponeDelay(attempts: number, retryAfter = 0, base = BACKOFF_BASE): number {
  return Math.max(retryDelay(attempts, base), Math.min(retryAfter, MAX_RETRY_AFTER));
}

/** Whether a failed summary step moves the row to `failed_summary`. */
export function summaryGivesUp(attempts: number, code: string, age: number): boolean {
  if (code === Code.LLM_BUDGET_EXHAUSTED || attempts < SUMMARY_GIVE_UP_ATTEMPTS) return false;
  return !TRANSIENT_SUMMARY_CODES.has(code) || age >= SUMMARY_RETRY_WINDOW;
}
