/**
 * The backup end to end in workerd, over real buckets and a fake of Storage's BackupObjects: the Alarm writes and copies
 * it with the owner's files, and an object that lost everything takes it back by itself and sends the books to the
 * converter again. Invented books only.
 */
import { Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { Mark_Color as Color } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALARM_RETRY_MS } from '../../src/limits.ts';
import {
  addBook,
  convertNext,
  ready,
  reasonOf,
  rejection,
  sendBook,
  startHarness,
  until,
  type Harness,
} from './harness.ts';

const A = 'invented-book-a';
const HALF = 'invented-half-sent';
let h: Harness;
beforeEach(async () => {
  h = await startHarness();
  await ready(h);
});
afterEach(async () => {
  await h.dispose();
});

const status = () => h.backupApi.getBackupStatus({ name: 'backupStatus' });
const shelf = () => h.api.getShelf({ name: 'shelf' });
const parts = async () => (await shelf()).books.find(({ name }) => name.endsWith(HALF))?.uploadedParts;
const mark = {
  name: `books/${A}/marks/a-mark-made-here`,
  startBlock: 'b1',
  endBlock: 'b1',
  quote: 'first',
  color: Color.BLUE,
};

/** The revision of the book when it was backed up. */
async function backedUp(): Promise<number> {
  await addBook(h, A);
  await convertNext(h);
  const { revision = 0 } = (await shelf()).books[0] ?? {};
  await h.api.updateMark({ mark, allowMissing: true });
  await h.api.recordReading({
    name: `books/${A}/reading`,
    place: { block: 'b2', offset: 3, chapter: 0, page: 1, letter: 43, device: 'phone' },
    readSeconds: 60,
    day: new Date().toISOString().slice(0, 10),
  });
  await sendBook(h, HALF);
  expect(await parts()).toEqual([0]);
  await h.state('startBackup');
  await until('the copy', async () => {
    const { objects } = await h.copies();
    const { lastBackup } = await status();
    return lastBackup !== '' && objects.some(({ key }) => key === `${lastBackup}manifest.json`);
  });
  return revision;
}

async function comesBack(revision: number): Promise<void> {
  await until(
    'the restore',
    async () => (await h.fetch('/api/v1/shelf')).status === 200 && (await shelf()).books.length === 2,
  );
  const book = async () => (await shelf()).books.find(({ name }) => name === `books/${A}`);
  expect(await book()).toMatchObject({ state: State.WAITING, revision: 0, markCount: 1 });
  // No backup holds the parts of a file on its way, so the page sends them all again.
  expect(await parts()).toEqual([]);
  expect(await convertNext(h)).toBe(A);
  // Past every conversion a device can still have from before.
  expect(await book()).toMatchObject({ state: State.READY, revision: revision + 101 });
}

describe('the backup', () => {
  it('arms a retry when the backup step rejects', async () => {
    expect(await h.state('failedStepDelay')).toBe(ALARM_RETRY_MS);
  });

  it('finds a shelf still empty after a converter asked it for work, so that a late copy may fill it', async () => {
    const refusal = async () => reasonOf(await rejection(h.backupApi.restoreBackup({ name: 'backupStatus' })));
    expect((await h.converter.claimBook({ edition: 1 })).bookId).toBe('');
    expect(await refusal()).toBe('BACKUP_NOT_FOUND');
    await addBook(h, A);
    expect(await refusal()).toBe('STORE_NOT_EMPTY');
  });

  it('holds the shelf and the owner’s files, not what a conversion makes again', async () => {
    await backedUp();
    const copied = (await h.copies()).objects.map(({ key }) => key);
    expect(copied).toContain(`evidence/originals/${A}/000`);
    expect(copied).not.toContain(`evidence/originals/${HALF}/000`);
    expect(copied.some((key) => key.includes('/tables/reading_days/'))).toBe(true);
    expect(copied.some((key) => key.includes('/tables/marks/'))).toBe(true);
    expect(copied.filter((key) => /passages|jobs/.test(key))).toEqual([]);
    // Outside loopback the dev login counts as no login at all; the backup has nothing to report.
    expect((await h.opsStatus()).signals.map(({ code }) => code)).toEqual(['access_not_configured']);
  });

  it('brings a lost shelf back from the bucket', async () => {
    const revision = await backedUp();
    await h.empty('FILES');
    await h.state('loseEverything');
    await comesBack(revision);
  });

  it('brings everything back from the second copy on a new account', async () => {
    const revision = await backedUp();
    await h.empty('FILES');
    await h.empty('BACKUPS');
    await h.state('loseEverything');
    await comesBack(revision);
  });
});
