/**
 * An account without a name that is a copy of a named one: the finance app shows one bank account twice for a while.
 * Only the named one counts. It is a copy when one named account has most of its rows, or the very same balances.
 */
import { accountKey, groupBalances, type BalancePoint, type ClassifiedEntry } from './types.ts';

/** What the hand-over writes for an account without a name (`nameOf` in Personal MCP). */
const NAMELESS = new Set(['', '（无名称）']);
/** The share of the nameless account's rows that the named one must have too. */
const COPIED_SHARE = 0.5;
/** Balances that are equal on so many days, and on every day that both have, are one account's. */
const EQUAL_DAYS = 5;

const isNameless = ({ account, accountEnding }: Pick<ClassifiedEntry, 'account' | 'accountEnding'>): boolean =>
  accountEnding === '' && NAMELESS.has(account);

function sameRow({ day, merchant, amountCents, kind }: ClassifiedEntry): string {
  return `${day}\0${merchant}\0${amountCents}\0${kind}`;
}

/** How often each row occurs in each named account. */
function rowsByAccount(entries: readonly ClassifiedEntry[]): Map<string, Map<string, number>> {
  const all = new Map<string, Map<string, number>>();
  for (const entry of entries) {
    if (isNameless(entry) || entry.excluded) continue;
    const key = accountKey(entry.account, entry.accountEnding);
    const own = all.get(key) ?? new Map<string, number>();
    own.set(sameRow(entry), (own.get(sameRow(entry)) ?? 0) + 1);
    all.set(key, own);
  }
  return all;
}

/** The rows that `original` has too, one for one. */
function copiesIn(rows: readonly ClassifiedEntry[], original: ReadonlyMap<string, number>): Set<ClassifiedEntry> {
  const left = new Map(original);
  return new Set(
    rows.filter((row) => {
      const count = left.get(sameRow(row)) ?? 0;
      left.set(sameRow(row), count - 1);
      return count > 0;
    }),
  );
}

export function dropNamelessCopies(entries: readonly ClassifiedEntry[]): ClassifiedEntry[] {
  const nameless = entries.filter(isNameless);
  if (nameless.length === 0) return [...entries];
  const [copies = new Set<ClassifiedEntry>()] = [...rowsByAccount(entries).values()]
    .map((original) => copiesIn(nameless, original))
    .sort((a, b) => b.size - a.size);
  return copies.size < nameless.length * COPIED_SHARE ? [...entries] : entries.filter((entry) => !copies.has(entry));
}

/** The balances without those of a nameless account that a named one has too. */
export function dropCopiedBalances(balances: readonly BalancePoint[]): BalancePoint[] {
  const all = [...groupBalances(balances.filter(({ balanceCents }) => balanceCents !== 0)).values()];
  const named = all
    .filter(([first]) => first !== undefined && !isNameless(first))
    .map((points) => new Map(points.map(({ day, balanceCents }) => [day, balanceCents])));
  const copied = new Set<string>();
  for (const points of all) {
    const [first] = points;
    if (first === undefined || !isNameless(first)) continue;
    const isCopy = named.some((original) => {
      const shared = points.filter(({ day }) => original.has(day));
      return shared.length >= EQUAL_DAYS && shared.every(({ day, balanceCents }) => original.get(day) === balanceCents);
    });
    if (isCopy) copied.add(accountKey(first.account, first.accountEnding));
  }
  return balances.filter(({ account, accountEnding }) => !copied.has(accountKey(account, accountEnding)));
}
