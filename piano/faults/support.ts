/** The page as the fault tests play it, with an invented piece of one small file. */
import { createHash } from 'node:crypto';
import type { HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import { PianoUiService } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import { Piece_Kind as Kind } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { expect, waitFor, type RunningService } from '@ziyixi/service-test';

const HOUR = 3_600_000;
export const FILE = '%PDF-1.7 an invented score';
export const PIECE = 'pieces/invented-piece-1';
export const pieceId = PIECE.slice('pieces/'.length);
export const piece = { title: 'An Invented Minuet', kind: Kind.PDF, fileSizes: [FILE.length] };

export const page = (service: RunningService): HttpClient<ShapeOf<typeof PianoUiService>> =>
  service.client(PianoUiService, { headers: { 'content-type': 'application/json' } });

/** Sends the piece's only part; the HTTP status. */
export async function sendFile(service: RunningService): Promise<number> {
  const digest = createHash('sha256').update(FILE).digest('hex');
  const answer = await service.fetch(`/upload/${pieceId}/0`, {
    method: 'PUT',
    headers: {
      origin: new URL((await service.fetch('/health')).url).origin,
      'x-csrf-token': '1',
      'x-part-sha256': digest,
    },
    body: FILE,
  });
  return answer.status;
}

/**
 * Makes the piece's place. A new shelf first asks Storage whether there is a backup of itself; one that hears nothing
 * asks again for an hour before it opens.
 */
export async function makePlace(service: RunningService): Promise<void> {
  const make = () => waitFor(() => page(service).createPiece({ pieceId, piece }), { timeout: 3000 });
  try {
    await make();
  } catch {
    await service.advanceClock(1.1 * HOUR);
    await make();
  }
}

/** Puts the piece on the shelf, with its file. */
export async function addPiece(service: RunningService): Promise<void> {
  await makePlace(service);
  expect(await sendFile(service)).toBe(200);
  await page(service).finishUpload({ name: PIECE });
}

export const download = (service: RunningService): Promise<Response> => service.fetch(`/files/${pieceId}`);
