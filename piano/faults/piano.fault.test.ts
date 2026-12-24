/**
 * The shelf while R2, Storage, Home, Access or the machine fails: the production bundle and its Durable Object, over
 * days of the Worker's own clock. The piece is invented.
 */
import { Stroke_Color as Color } from '@ziyixi/proto/piano/ui/v1/notes_pb';
import { PianoUiService } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import { Piece_State as State } from '@ziyixi/proto/piano/ui/v1/score_pb';
import {
  blackhole,
  callReal,
  eventually,
  expect,
  expectCall,
  fail,
  reply,
  serviceTest,
  waitFor,
} from '@ziyixi/service-test';
import { backupFaults, pastFirstHour } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programFilesFaults, programsFaults } from '@ziyixi/service-test/programs';
import { status, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';
import { addPiece, download, FILE, makePlace, page, PIECE, piece, pieceId, sendFile } from './support.ts';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const FILES = /^evidence\/scores\//;

serviceTest('takes a part again after R2 failed, and never says one is here that is not', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  expectCall(test.binding('BACKUPS'), { method: 'put', key: FILES }).willOnce(fail());
  const service = await test.start();
  await makePlace(service);
  expect(await sendFile(service)).toBe(503);
  const { pieces } = await page(service).getShelf({ name: 'shelf' });
  expect(pieces).toMatchObject([{ state: State.UPLOADING, uploadedParts: [] }]);
  await expect(page(service).finishUpload({ name: PIECE })).rejects.toThrow();
  expect(await sendFile(service)).toBe(200);
  await page(service).finishUpload({ name: PIECE });
  expect(await (await download(service)).text()).toBe(FILE);
});

serviceTest('answers that a file is unavailable while R2 is silent, and the next time sends it', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  expectCall(test.binding('BACKUPS'), { method: 'get', key: FILES }).willOnce(blackhole());
  const service = await test.start({ timeScale: 0.02 });
  await addPiece(service);
  expect((await download(service)).status).toBe(503);
  expect(await (await download(service)).text()).toBe(FILE);
});

serviceTest('keeps the piece, its notes and a half-sent file when the machine dies', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const service = await test.start();
  await makePlace(service);
  expect(await sendFile(service)).toBe(200);
  const strokes = [{ strokeId: 'stroke-1', page: 1, color: Color.RED, width: 20, coordinates: [1, 2, 3, 4] }];
  const change = () => page(service).changeNotes({ name: `${PIECE}/notes`, strokes });
  expect(await change()).toMatchObject({ previousRevision: 0, revision: 1 });
  await service.kill();
  await service.restart();
  // The page never heard the answer, so it sends the same again.
  expect(await change()).toMatchObject({ previousRevision: 1, revision: 1 });
  expect(await page(service).finishUpload({ name: PIECE })).toMatchObject({ state: State.READY, notesRevision: 1 });
  expect((await page(service).getNotes({ name: `${PIECE}/notes` })).strokes).toMatchObject(strokes);
});

serviceTest('deletes a purged piece’s files although R2 fails or is silent at first', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const deleted = expectCall(test.binding('BACKUPS'), { method: 'delete', args: [[FILES]] });
  deleted.willOnce(fail()).willOnce(blackhole()).willOnce(callReal());
  const service = await test.start({ timeScale: 0.02 });
  await addPiece(service);
  await page(service).deletePiece({ name: PIECE });
  await service.advanceClock(31 * DAY);
  await eventually(async () => expect((await page(service).getShelf({ name: 'shelf' })).pieces).toEqual([]));
  await service.advanceClock(36 * DAY);
  for (const failed of [1, 2]) {
    await service.logged(/\{"alarm":\{"error":/u, failed);
    await service.advanceClock(MINUTE);
  }
  await eventually(() => expect(deleted.calls).toBe(3));
});

serviceTest('goes on and tells Home while Storage refuses the second copy', async ({ binding, start }) => {
  expectCall(binding('BACKUP_COPIES')).willRepeatedly(fail('PERMISSION_DENIED'));
  const service = await start();
  await addPiece(service);
  await service.advanceClock(4 * DAY);
  await eventually(async () => {
    const codes = (await status(service)).signals.map(({ code }) => code);
    expect(codes.some((code) => code.startsWith('second_copy_'))).toBe(true);
    expect(codes).not.toContain('backup_failed');
  });
  expect(await (await download(service)).text()).toBe(FILE);
});

serviceTest('has the devices wait for a Storage without a Dropbox, for a week', async ({ binding, start }) => {
  expectCall(binding('BACKUP_COPIES')).willRepeatedly(fail('NOT_CONFIGURED'));
  const service = await start();
  const add = () => addPiece(service);
  await expect(add()).rejects.toThrow();
  // What they hold now would keep the shelf's own copy from coming back.
  await pastFirstHour(service);
  await expect(add()).rejects.toThrow();
  await service.advanceClock(6 * DAY);
  await expect(add()).rejects.toThrow();
  await service.advanceClock(DAY);
  await add();
  expect(await (await download(service)).text()).toBe(FILE);
});

serviceTest('opens the page while Home does not say which private apps there are', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const answer = await (await start({ timeScale: 0.1 })).fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(await answer.text()).toContain('<title>练琴</title>');
});

serviceTest('takes no change that does not come from its own page', async ({ start }) => {
  const service = await start();
  const headers = { 'content-type': 'application/json' };
  const post = { method: 'POST', headers, body: '{}' };
  expect((await service.fetch('/api/v1/pieces?piece_id=invented-piece-1', post)).status).toBe(403);
  expect((await service.fetch('/upload/invented-piece-1/0', { method: 'PUT', body: FILE })).status).toBe(403);
});

backupFaults({ fill: addPiece });
loginFaults('https://piano.ziyixi.science/', ({ binding }) => {
  expectCall(binding('SHELL')).willRepeatedly(reply([]));
});
programsFaults(
  'PianoApi',
  PianoUiService,
  {
    ready: (service) => waitFor(() => page(service).getShelf({ name: 'shelf' }), { timeout: 3000 }),
    read: (api) => api.getShelf({ name: 'shelf' }),
    change: (api) => api.createPiece({ pieceId, piece }),
  },
  ({ binding }) => {
    fakeBackupCopies(binding('BACKUP_COPIES'));
  },
);
programFilesFaults('PianoApi', async (test) => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
  const service = await test.start();
  await makePlace(service);
  const files = async () => {
    await page(service).finishUpload({ name: PIECE });
    return { [`/files/${pieceId}`]: FILE };
  };
  return { service, part: { path: `/upload/${pieceId}/0`, content: FILE }, files };
});
statusFaults('piano', [], ({ binding }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
});
