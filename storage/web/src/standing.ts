/** How each step of the strip stands now: Dropbox and the writes, the second copies, the scan, the trash, the drills. */
import { monthDay, type State } from '@ziyixi/ui-charts';
import {
  CleanupBatch_State as Batch,
  DropboxSpace_State as Space,
  ObjectScan_State as Scan,
  Quota_State,
  type CleanupBatch,
  type ObjectScan,
} from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { ago, MINUTE, ms, num, percent } from './format.ts';
import { drilled, isCounted, isFresh, lastWrite, secondCopies, writtenOn, type Model } from './model.ts';
import { AT_QUOTA, reasonOf } from './names.ts';

export interface Standing {
  readonly state: State;
  readonly text: string;
  /** What is wrong and what to do, for the window. */
  readonly title?: string;
  readonly hint?: string;
  /** The button for it, when what to do is in the window 额度和连接. */
  readonly way?: string;
}

const WAYS: Readonly<Record<string, string>> = {
  NOT_CONFIGURED: '去连接',
  CONNECTION_INVALID: '去重新连接',
  QUOTA_EXCEEDED: '去看额度',
};

/** The code of the provider's error that no later success has answered yet; empty when there is none. */
export function openError(model: Model): string {
  const settings = model.overview.settings;
  if (settings === undefined || settings.lastProviderError === '') return '';
  // A full Dropbox still answers reads, so only a later successful write shows that space was freed.
  const since = ms(
    settings.lastProviderError === 'INSUFFICIENT_SPACE' ? settings.lastWriteSuccessTime : settings.lastSuccessTime,
  );
  return ms(settings.lastProviderErrorTime) < since ? '' : settings.lastProviderError;
}

/** From this much of the Dropbox account on, the owner should free space: a full one refuses every write. */
const DROPBOX_NEARLY_FULL = 0.9;

function nearlyFull({ overview, used, limit }: Model): Standing | null {
  const { space, quota } = overview;
  const share =
    space?.state === Space.OBSERVED && space.allocatedBytes > 0 ? space.usedBytes / space.allocatedBytes : 0;
  if (share >= DROPBOX_NEARLY_FULL)
    return {
      state: 'warn',
      text: 'Dropbox 快满了',
      title: `Dropbox 已经用了 ${percent(share)}`,
      hint: '满了以后所有应用都写不进来，请先腾出空间。',
    };
  if (quota?.state !== Quota_State.WARNING) return null;
  return {
    state: 'warn',
    text: '备份额度快满了',
    title: `备份额度已经用了 ${percent(used / limit)}`,
    hint: `满了以后，设成“${AT_QUOTA.off}”的应用写不进来；可以调高额度，或者减少占用。`,
    way: '去看额度',
  };
}

/** Dropbox and the writes into it. */
export function writing(model: Model): Standing {
  const { overview, today } = model;
  if (overview.settings?.connected !== true)
    return { state: 'danger', text: '没连上 Dropbox', ...pick('NOT_CONFIGURED') };
  const error = openError(model);
  if (error !== '') return { state: reasonOf(error).state, text: reasonOf(error).title, ...pick(error) };
  if (overview.quota?.state === Quota_State.EXCEEDED)
    return { state: 'danger', text: '备份额度满了', ...pick('QUOTA_EXCEEDED') };
  const written = writtenOn(model.history, today);
  const lost = written?.parts.filter(({ record }) => record.failures > 0 && (record.files ?? 0) === 0).length ?? 0;
  if (lost > 0)
    return {
      state: 'warn',
      text: `${lost} 个应用还没写成`,
      title: `今天有 ${lost} 个应用写入失败，还没重试成功`,
      hint: '原因见“活动”里最近的失败。',
    };
  const full = nearlyFull(model);
  if (full !== null) return full;
  return { state: 'ok', text: written === null ? '今天还没有' : `今天 ${num(written.files)} 个` };
}

function pick(code: string): Pick<Standing, 'title' | 'hint' | 'way'> {
  const { title, hint } = reasonOf(code);
  const way = WAYS[code];
  return { title, hint, ...(way === undefined ? {} : { way }) };
}

export function copying(model: Model): Standing {
  const copies = secondCopies(model.overview);
  if (copies.length === 0) return { state: 'unknown', text: '还没有' };
  const fresh = copies.filter((copy) => isFresh(lastWrite(model.history, copy.namespace), model.now)).length;
  if (fresh === copies.length) return { state: 'ok', text: `${fresh} / ${copies.length} 最近一天到齐` };
  if (isCounted(model.firstCounted, model.now))
    return { state: 'warn', text: `${fresh} / ${copies.length} 最近一天到齐` };
  return {
    state: 'unknown',
    text: `${fresh} / ${copies.length} 已经记到`,
    title: '每天的写入刚开始记',
    hint: '还没记到的，下一次备份后就会出现。',
  };
}

const SCAN_STALE = 10 * MINUTE;

export const scanStopped = (scan: ObjectScan, now: number): boolean =>
  scan.state === Scan.RUNNING && now - ms(scan.updateTime) >= SCAN_STALE;

export const scanRunning = (scan: ObjectScan | undefined, now: number): boolean =>
  scan?.state === Scan.RUNNING && !scanStopped(scan, now);

export function scanning(model: Model): Standing {
  const scan = model.overview.objectScan;
  if (scan === undefined) return { state: 'unknown', text: '还没核对过' };
  if (scan.state === Scan.SUCCEEDED) return { state: 'ok', text: `${ago(ms(scan.endTime), model.now)}对过一遍` };
  if (scan.state === Scan.FAILED) return { state: 'warn', text: '上次没核对完' };
  if (scanStopped(scan, model.now)) return { state: 'warn', text: '核对中断了' };
  return { state: 'ok', text: `正在核对，${num(scan.objectCount)} 个` };
}

/** Batches whose files wait in the trash to be deleted. */
export const inTrash = (batches: readonly CleanupBatch[]): CleanupBatch[] =>
  batches.filter((batch) => batch.state === Batch.TRASHED);

/** Those of them that leave when their time comes: not one of a namespace whose cleanup is off. */
export function leaving(overview: Model['overview']): CleanupBatch[] {
  const on = new Set((overview.quota?.namespaces ?? []).filter((each) => each.cleanupEnabled).map(({ name }) => name));
  return inTrash(overview.cleanupBatches).filter((batch) => on.has(`namespaces/${batch.namespace}`));
}

/** How many files stayed in the trash when their batch was moved back: they are kept there and never deleted. */
export const heldFiles = (batches: readonly CleanupBatch[]): number =>
  batches.reduce((sum, batch) => sum + (batch.state === Batch.HELD ? batch.heldCount : 0), 0);

export function trash(model: Model): Standing {
  const batches = model.overview.cleanupBatches;
  const held = heldFiles(batches);
  if (held > 0) return { state: 'warn', text: `${num(held)} 个文件没能移回` };
  const waiting = inTrash(batches);
  if (waiting.length === 0) return { state: 'idle', text: '空的' };
  const due = leaving(model.overview);
  if (due.length === 0) return { state: 'ok', text: `${waiting.length} 批，先不删` };
  const next = Math.min(...due.map((batch) => ms(batch.purgeTime) || Number.POSITIVE_INFINITY));
  return {
    state: 'ok',
    text: Number.isFinite(next) ? `${waiting.length} 批，${monthDay(next)} 起删除` : `${waiting.length} 批`,
  };
}

export function drills(model: Model): Standing {
  const copies = model.overview.copies.filter((copy) => drilled(copy) !== 'elsewhere');
  if (copies.length === 0) return { state: 'unknown', text: '没有开' };
  const passed = copies.filter((copy) => drilled(copy) === 'passed');
  const failed = copies.filter((copy) => drilled(copy) === 'failed').length;
  if (failed > 0) return { state: 'danger', text: `${failed} 个没恢复成功` };
  const newest = Math.max(0, ...passed.map((copy) => ms(copy.lastPassTime)));
  if (passed.length < copies.length)
    return { state: passed.length === 0 ? 'unknown' : 'ok', text: `${passed.length} / ${copies.length} 通过` };
  return { state: 'ok', text: `${monthDay(newest)} 全部通过` };
}
