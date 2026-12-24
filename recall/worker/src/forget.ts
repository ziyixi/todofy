/**
 * 删除这个网站的记录 (../../docs/design.md §2.3): every page one of the owner's 只记网站 patterns covers goes the way
 * DeletePage takes one (retention.ts). One press marks the pages it covers by their rowids, which no later page ever
 * gets (AUTOINCREMENT), and deletes the first FORGET_BATCH; the alarm takes the others, a batch a run. So neither a
 * closed tab nor a restarted object leaves the work half done, and a page first recorded later stays. A marked page read
 * again before its turn, which only happens once its rule is gone, goes with that visit.
 */
import { matches, type Pattern } from '../../shared/denylist.ts';
import { rootUrl, siteOf } from '../../shared/url.ts';
import { parseUrl } from './ingest.ts';
import { FORGET_BATCH } from './limits.ts';
import { deletePage, deletePageBlobs } from './retention.ts';
import { hostKeyRange, utcDay, type Store } from './store.ts';

/** The meta row with the rowids of the marked pages still to delete (a JSON array). */
const FORGET_KEY = 'forget_pages';

function marked(store: Store): number[] {
  return JSON.parse(store.getMeta(FORGET_KEY) ?? '[]') as number[];
}

/**
 * The live pages a pattern covers. The index narrows them to the host and its subdomains (a site has no `www.`); each
 * URL is then judged as a new visit's is, so that nothing the pattern would not catch is among them. In the order they
 * are deleted: the bare sites first, for visits since the rule go on adding to them and one after the press must meet
 * a new page; then the latest read, for deleting a site's first page reads all its others for the new first visit.
 */
export function coveredPages(store: Store, pattern: Pattern): number[] {
  const [low, high] = hostKeyRange(siteOf(pattern.host), false);
  const covered = store
    .all<{ rowid: number; url: string }>(
      `SELECT rowid, url FROM pages WHERE host_key >= ? AND host_key < ? ORDER BY last_visit_ms DESC, rowid DESC`,
      low,
      high,
    )
    .filter(({ url }) => {
      const parsed = parseUrl(url);
      return parsed !== null && matches(pattern, parsed.host, parsed.paths);
    });
  const bare = ({ url }: { readonly url: string }) => url === rootUrl(url);
  return [...covered.filter(bare), ...covered.filter((page) => !bare(page))].map(({ rowid }) => rowid);
}

/** Deletes the first batch of the pages and keeps the rest marked; answers the rowids deleted. */
function takeBatch(store: Store, rowids: readonly number[], now: number): number[] {
  const deleted: number[] = [];
  for (const rowid of rowids.slice(0, FORGET_BATCH)) {
    // One the owner deleted by itself meanwhile is gone already.
    const page = store.one<{ id: string }>(`SELECT id FROM pages WHERE rowid = ?`, rowid);
    if (page !== undefined && deletePage(store, page.id, now) !== null) deleted.push(rowid);
  }
  const rest = rowids.slice(FORGET_BATCH);
  if (rest.length > 0) store.setMeta(FORGET_KEY, JSON.stringify(rest));
  else store.deleteMeta(FORGET_KEY);
  return deleted;
}

/** What one press does inside its transaction: the pages counted, those deleted now, and how many are still marked. */
export function forgetPages(
  store: Store,
  pattern: Pattern,
  now: number,
): { readonly count: number; readonly deleted: readonly number[]; readonly remaining: number } {
  const covered = coveredPages(store, pattern);
  const others = new Set(marked(store));
  for (const rowid of covered) others.delete(rowid);
  const deleted = takeBatch(store, [...covered, ...others], now);
  return { count: covered.length, deleted, remaining: Math.max(0, covered.length - FORGET_BATCH) };
}

/** Whether pages a press marked are still to delete. */
export function forgetting(store: Store): boolean {
  return store.getMeta(FORGET_KEY) !== null;
}

/** The alarm's step: the next marked pages, their files out of R2 right after. The caller checks maintenanceAllowed. */
export async function forgetStep(
  store: Store,
  bucket: R2Bucket,
  transact: <T>(fn: () => T) => T,
  now: number,
): Promise<void> {
  const deleted = transact(() => {
    const batch = takeBatch(store, marked(store), now);
    // Charged at once: a pass that fails after this charges nothing, and the next one, a minute later, asks the day's
    // allowance again.
    store.chargeRows(utcDay(now));
    return batch;
  });
  await deletePageBlobs(store, bucket, deleted);
}
