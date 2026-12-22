/**
 * Reading a block as a picture (../../docs/design.md §5). The browser compares the block's picture with the notified one,
 * and with a change's still waiting to be confirmed, from two shots a second apart, so that what moves by itself is left
 * out (../page/picture.ts). The check then goes on as for a text whose one line stands for the picture: the same line as
 * a picture it does not differ from, or a new one. The pictures themselves are the snapshots' reading evidence, so a
 * check without them is a failure, never "no change".
 */
import { readsPicture, type ReadConfig } from './config.ts';
import { evidenceImage } from './evidence.ts';
import { DAY } from './limits.ts';
import type { Obtained } from './obtain.ts';
import { toBase64 } from './browser-page.ts';
import { decodeSnapshot } from './snapshot.ts';
import type { Store, WatchRow } from './store.ts';
import type { Evaluation } from './triggers.ts';

/** A picture seen before, as a JPEG in base64, and the line that stands for it. */
export interface KnownPicture {
  readonly line: string;
  readonly jpeg: string;
}

export interface PictureDeps {
  readonly store: Store;
  readonly evidenceStore?: R2Bucket | undefined;
}

async function pictureOf(deps: PictureDeps, bucket: R2Bucket, snapshotId: number | null | undefined) {
  const snapshot = snapshotId == null ? undefined : deps.store.snapshot(snapshotId);
  const image = snapshot === undefined ? null : await evidenceImage(deps.store, bucket, snapshot.evidence_ref ?? '');
  if (snapshot === undefined || image === null) return null;
  const { lines } = await decodeSnapshot(snapshot.body);
  return { line: lines[0] ?? '', jpeg: toBase64(image) };
}

/**
 * The pictures a check compares with: the notified one, then the waiting change's. Null: they cannot be read now. A
 * notified state whose picture is gone is given up, so the check sets it again.
 */
export async function knownPictures(deps: PictureDeps, row: WatchRow): Promise<readonly KnownPicture[] | null> {
  if (deps.evidenceStore === undefined) return null;
  if (row.baseline_id === null || row.baseline_read_hash !== row.read_hash) return [];
  try {
    const told = await pictureOf(deps, deps.evidenceStore, row.baseline_id);
    if (told === null) {
      deps.store.updateWatch(row.id, { baseline_read_hash: null });
      return [];
    }
    const pending = row.pending_change === null ? undefined : deps.store.change(row.id, row.pending_change);
    const waiting = await pictureOf(deps, deps.evidenceStore, pending?.snapshot_id);
    return waiting === null ? [told] : [told, waiting];
  } catch {
    return null;
  }
}

/** Twelve letters that no mask takes for a random token (normalize.ts), and no hexadecimal ones. */
function newLine(): string {
  const letters = 'ghijklmnopqrstuvwxyz';
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => letters[byte % letters.length]).join('');
}

/** The browser's answer for a picture as the check's text; its evidence is kept only for a picture not seen before. */
export function pictureAnswer(obtained: Obtained, config: ReadConfig, known: readonly KnownPicture[]): Obtained {
  if (obtained.kind !== 'answer') return obtained;
  const { evidence, block, ...answer } = obtained;
  const differs = block?.difference?.differs;
  if (block === undefined || differs === undefined || evidence?.screenshot == null)
    return { ...answer, kind: 'failed', failure: 'EVIDENCE_UNAVAILABLE', retryAfter: null };
  const minPercent = config.trigger.kind === 'picture' ? config.trigger.minPercent : 0;
  const same = known.find((_, index) => (differs[index] ?? 100) < minPercent);
  const line = same?.line ?? newLine();
  return {
    ...answer,
    body: new TextEncoder().encode(`<p data-watch-block>${line}</p>`),
    block,
    ...(same === undefined ? { evidence } : {}),
  };
}

/** How much of the picture differs from the notified one, in percent (undefined: there is none, or a text was read). */
export function changedPercent(config: ReadConfig, obtained: Obtained): number | undefined {
  return readsPicture(config) && obtained.kind === 'answer' ? obtained.block?.difference?.differs[0] : undefined;
}

/** What a picture that was another one at every look is suppressed with (record.ts). */
export const SELF_CHANGING_PICTURE = '画面每次打开都不一样，是它自己在变';

/**
 * A picture that never came out the same twice is not looked at again and again: for a day after that, a difference is
 * one more of the same.
 */
export function unlessSelfChanging(
  store: Store,
  row: WatchRow,
  config: ReadConfig,
  evaluation: Evaluation,
  now: number,
): Evaluation {
  if (!evaluation.fired || !readsPicture(config)) return evaluation;
  const [last] = store.changes({ watchId: row.id, states: ['suppressed'], limit: 1 });
  if (last?.small_reason !== 'SELF_CHANGING' || now - last.detect_time >= DAY) return evaluation;
  return { ...evaluation, fired: false, reason: 'SELF_CHANGING', summary: SELF_CHANGING_PICTURE };
}
