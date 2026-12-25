/**
 * Rows of an account without a name that a named account has too: the finance app shows one bank account twice for a
 * while. Only the named one counts.
 */
import type { ClassifiedEntry } from './types.ts';

/** What the hand-over writes for an account without a name (`nameOf` in Personal MCP). */
const NAMELESS = new Set(['', '（无名称）']);

const isNameless = ({ account, accountEnding }: ClassifiedEntry): boolean =>
  accountEnding === '' && NAMELESS.has(account);

function sameRow({ day, merchant, amountCents, kind }: ClassifiedEntry): string {
  return `${day}\0${merchant}\0${amountCents}\0${kind}`;
}

export function dropNamelessCopies(entries: readonly ClassifiedEntry[]): ClassifiedEntry[] {
  const named = new Map<string, number>();
  for (const entry of entries) if (!isNameless(entry)) named.set(sameRow(entry), (named.get(sameRow(entry)) ?? 0) + 1);
  return entries.filter((entry) => {
    const left = named.get(sameRow(entry)) ?? 0;
    if (!isNameless(entry) || left === 0) return true;
    named.set(sameRow(entry), left - 1);
    return false;
  });
}
