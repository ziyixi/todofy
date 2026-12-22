/**
 * The backup end to end in workerd, over real buckets and a fake of Storage's BackupObjects: the Alarm writes and copies
 * it with the owner's files, and an object that lost everything takes it back by itself and sends the books to the
 * converter again. Invented books only.
 */
import { Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { Mark_Color as Color } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addBook, convertNext, ready, startHarness, until, type Harness } from './harness.ts';

const A = 'invented-book-a';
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
const mark = {
  name: `books/${A}/marks/a-mark-made-here`,
  startBlock: 'b1',
  endBlock: 'b1',
  quote: 'first',
  color: Color.BLUE,
};

async function backedUp(): Promise<void> {
  await addBook(h, A);
  await convertNext(h);
  await h.api.updateMark({ mark, allowMissing: true });
  await h.state('startBackup');
  await until('the copy', async () => {
    const { objects } = await h.copies();
    const { lastBackup } = await status();
    return lastBackup !== '' && objects.some(({ key }) => key === `${lastBackup}manifest.json`);
  });
}

async function comesBack(): Promise<void> {
  await until(
    'the restore',
    async () => (await h.fetch('/api/v1/shelf')).status === 200 && (await shelf()).books.length === 1,
  );
  expect(await shelf()).toMatchObject({
    books: [{ name: `books/${A}`, state: State.WAITING, revision: 0, markCount: 1 }],
  });
  expect(await convertNext(h)).toBe(A);
  expect((await shelf()).books[0]).toMatchObject({ state: State.READY, revision: 2 });
}

describe('the backup', () => {
  it('holds the shelf and the owner’s files, not what a conversion makes again', async () => {
    await backedUp();
    const copied = (await h.copies()).objects.map(({ key }) => key);
    expect(copied).toContain(`evidence/originals/${A}/000`);
    expect(copied.some((key) => key.includes('/tables/marks/'))).toBe(true);
    expect(copied.filter((key) => /passages|jobs/.test(key))).toEqual([]);
    // Outside loopback the dev login counts as no login at all; the backup has nothing to report.
    expect((await h.opsStatus()).signals.map(({ code }) => code)).toEqual(['access_not_configured']);
  });

  it('brings a lost shelf back from the bucket', async () => {
    await backedUp();
    await h.empty('FILES');
    await h.state('loseEverything');
    await comesBack();
  });

  it('brings everything back from the second copy on a new account', async () => {
    await backedUp();
    await h.empty('FILES');
    await h.empty('BACKUPS');
    await h.state('loseEverything');
    await comesBack();
  });
});
