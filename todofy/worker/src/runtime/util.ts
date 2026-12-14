/** Shared clock, hashing and bounded stream helpers for todofy-core. */
import { sha256Hex } from '../core/backup.ts';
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

/**
 * Read a ReadableStream (or null) fully; returns null once it exceeds `limit` bytes, cancelling
 * the stream immediately so an oversized body is never buffered.
 */
export async function readCapped(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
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
