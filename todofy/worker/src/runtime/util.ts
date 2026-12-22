/** Shared clock, hashing and bounded stream helpers for todofy-core. */
import { sha256Hex } from '@ziyixi/backup-kit';
import { utf8Cut } from '../core/carryover.ts';

export { sha256Hex };

const encoder = new TextEncoder();

export function nowMs(): number {
  return Math.trunc(Date.now());
}

export function nowS(): number {
  return Math.floor(nowMs() / 1000);
}

export async function sha256Text(text: string): Promise<string> {
  return await sha256Hex(encoder.encode(text));
}

export function utf8Prefix(text: string, limit: number): string {
  return utf8Cut(text, limit);
}

export function errorName(error: unknown): string {
  if (error instanceof Error) return error.name || 'Error';
  return typeof error;
}

/** Safe string conversion for SQLite/D1/JSON `unknown` cells (never calls Object.prototype.toString). */
export function asStr(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

export function optStr(value: unknown): string | null {
  return value === null || value === undefined ? null : asStr(value);
}
