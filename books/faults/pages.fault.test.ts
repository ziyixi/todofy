/** A scanned page while the Model Router fails: the shelf goes on, and the converter gets the page when it asks again. */
import { expect, waitFor, type RunningService } from '@ziyixi/service-test';
import { aiFaultTests } from '@ziyixi/service-test/ai';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';
import { readPage } from '../worker/ai/read-page.ts';
import { addBook, bookOf, converter, sendPage } from './support.ts';

const SAID = 'An invented paragraph.';

/** The converter: the lease it holds, and the page it last sent. */
interface Set {
  lease: string;
  sent: Promise<unknown>;
}

/** Sends the page and lets the answer come when it does. */
function send(service: RunningService, set: Set): void {
  set.sent = sendPage(service, set.lease).catch(() => undefined);
}

aiFaultTests(readPage, {
  says: { blocks: [{ kind: 'text', text: SAID, level: 0, continued: false, box: [] }] },
  setUp: ({ binding }): Set => {
    fakeBackupCopies(binding('BACKUP_COPIES'));
    return { lease: '', sent: Promise.resolve() };
  },
  trigger: async (service, set) => {
    await addBook(service);
    set.lease = (await converter(service).claimBook({})).lease;
    send(service, set);
  },
  pass: async (service, set, ms) => {
    await set.sent;
    await service.advanceClock(ms);
    // The converter was silent for longer than its lease: it begins again.
    set.lease = (await converter(service).claimBook({})).lease;
    send(service, set);
  },
  unharmed: async (service) => {
    expect(await bookOf(service)).toMatchObject({ title: 'An Invented Book' });
  },
  done: async (service, set) => {
    await set.sent;
    await waitFor(async () => {
      const answer = await sendPage(service, set.lease);
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ blocks: [{ kind: 'text', text: SAID }] });
    });
    expect((await bookOf(service))?.readPageCount).toBe(1);
  },
});
