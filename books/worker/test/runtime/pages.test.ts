/** The pages of a scanned book: read by a model once, kept, counted, and waited for. Invented books only. */
import { FailBookRequest_Cause as Cause } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { Book_Failure as Failure, Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import {
  GenerateRequestSchema,
  GenerationSchema,
  type GenerateRequest,
} from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { Code } from '@ziyixi/proto/rpc-status';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readPage } from '../../ai/read-page.ts';
import { APART } from '../../src/limits.ts';
import { addBook, convertNext, ready, reasonOf, sha256, startHarness, type Harness } from './harness.ts';

const A = 'invented-book-a';
/** A greyscale JPEG frame header. */
const jpeg = (width: number, height: number) =>
  new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]);
const PICTURE = jpeg(500, 2000);
const BLOCKS = [
  { kind: 'heading', text: 'One', level: 1, continued: false, box: [] },
  { kind: 'picture', text: '', level: 0, continued: false, box: [50, 400, 450, 2010] },
];
const USAGE = { available: true, inputTokens: 4000, outputTokens: 900, estimatedCostMicrousd: 850, billingKind: 'api' };

let h: Harness;
let asked: GenerateRequest[];
type Says = MessageInitShape<typeof GenerationSchema>;
let says: Says | ((nth: number) => Says);
beforeEach(async () => {
  asked = [];
  says = { output: JSON.stringify({ blocks: BLOCKS }), usage: USAGE };
  h = await startHarness(undefined, async (request) => {
    const { message } = fromWire(GenerateRequestSchema, await request.json());
    asked.push(message);
    const answer = create(GenerationSchema, typeof says === 'function' ? says(asked.length) : says);
    answer.name = 'requests/1';
    answer.model = message.model;
    return Response.json(toWire(GenerationSchema, answer));
  });
  await ready(h);
  await addBook(h, A);
});
afterEach(async () => {
  await h.dispose();
});

const claim = async () => (await h.converter.claimBook({})).lease;
const pagePath = (page = 1) => `/api/convert/v1/books/${A}/pages/${String(page)}:read`;
const send = (lease: string, picture: Uint8Array = PICTURE, page = 1) =>
  h.machine(pagePath(page), {
    method: 'POST',
    headers: { 'x-lease': lease, 'content-type': 'image/jpeg' },
    body: picture as never,
  });
const book = async () => (await h.api.getShelf({ name: 'shelf' })).books[0];
const failed = (reason: string, code: Code) => ({
  output: '',
  error: { reason, code, message: 'synthetic', retryAfterSeconds: 0 },
});

it('reads a picture once, whatever becomes of the conversion, and says what it cost', async () => {
  const lease = await claim();
  const first = await send(lease);
  expect(first.status).toBe(200);
  const reading: unknown = await first.json();
  expect(reading).toEqual({
    blocks: [
      { kind: 'heading', text: 'One', level: 1 },
      { kind: 'picture', box: [100, 200, 900, 1000] },
    ],
  });
  expect(asked[0]).toMatchObject({
    model: 'claude-haiku-5-5',
    effort: 'low',
    feature: 'books.read-page',
    pictures: [{ mimeType: 'image/jpeg', dataBase64: btoa(String.fromCharCode(...PICTURE)) }],
  });
  expect(asked[0]?.input).toContain('500 pixels wide and 2000 pixels high');
  await h.converter.failBook({ lease, cause: Cause.CONVERTER });
  expect(await (await send(await claim())).json()).toEqual(reading);
  expect(asked).toHaveLength(1);
  expect(await book()).toMatchObject({ readPageCount: 1, readCostMicrousd: 850 });
});

it('leaves a book a model read alone when better books are made', async () => {
  const lease = await claim();
  await send(lease);
  await h.converter.failBook({ lease, cause: Cause.CONVERTER });
  await convertNext(h);
  expect((await h.converter.claimBook({ edition: 1 })).bookId).toBe('');
  expect(await book()).toMatchObject({ state: State.READY, readPageCount: 1 });
});

it('knows a book a model read again by its kept pages, on a shelf that forgot them', async () => {
  await send(await claim());
  await h.state('loseEverything');
  await ready(h);
  await addBook(h, A);
  const lease = await claim();
  await send(lease);
  await h.converter.failBook({ lease, cause: Cause.CONVERTER });
  await convertNext(h);
  expect((await h.converter.claimBook({ edition: 1 })).bookId).toBe('');
  expect(await book()).toMatchObject({ state: State.READY, readPageCount: 0 });
  expect(asked).toHaveLength(1);
});

it('turns a wide picture’s pixels into rounded thousandths of each side, stopping at the edges', async () => {
  says = { output: JSON.stringify({ blocks: [{ ...BLOCKS[1], box: [-1, 150, 1501, 499] }] }), usage: USAGE };
  const answer = await send(await claim(), jpeg(2000, 500));
  expect(await answer.json()).toEqual({ blocks: [{ kind: 'picture', box: [0, 300, 751, 998] }] });
  expect(asked[0]?.input).toContain('2000 pixels wide and 500 pixels high');
});

function pictureOfSize(bytes: number) {
  const picture = new Uint8Array(bytes);
  picture.set(PICTURE);
  return picture;
}

it('accepts a complete picture at the byte limit', async () => {
  const answer = await h.completePicture(pagePath(), await claim(), pictureOfSize(1_500_000));
  expect(answer.status, reasonOf(await answer.json())).toBe(200);
  expect(asked).toHaveLength(1);
  expect(asked[0]?.pictures[0]?.dataBase64.length).toBe(2_000_000);
});

it('takes only a picture it can send on, from the converter that has the book', async () => {
  const lease = await claim();
  expect(reasonOf(await (await send('another-lease')).json())).toBe('LEASE_LOST');
  const oversized = pictureOfSize(1_500_001);
  // The Worker answers from Content-Length before reading. A client still writing to its closed
  // socket can get EPIPE. Check this early answer and also the complete picture inside workerd.
  const early = await h.machine(pagePath(), {
    method: 'POST',
    headers: { 'x-lease': lease, 'content-type': 'image/jpeg', 'content-length': String(oversized.byteLength) },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversized.subarray(0, 1));
      },
    }),
    duplex: 'half',
  } as RequestInit);
  // Read at once: the Worker closes this connection, and an answer left unread is lost with it.
  const answers: [number, unknown][] = [[early.status, await early.json()]];
  const complete = await h.completePicture(pagePath(), lease, oversized);
  answers.push([complete.status, await complete.json()]);
  for (const [status, rejection] of answers) {
    expect(status).toBe(400);
    expect(reasonOf(rejection)).toBe('BAD_REQUEST');
    expect(rejection).toMatchObject({ error: { message: 'the picture has no length, or is too large' } });
  }
  for (const bad of [new Uint8Array(100), PICTURE.subarray(0, 11), jpeg(500, 0)])
    expect(reasonOf(await (await send(lease, bad)).json())).toBe('BAD_REQUEST');
  expect(asked).toHaveLength(0);
  expect(await h.keys('FILES', `${A}/read/`)).toEqual([]);
});

it('tells a page it cannot read from a reader that is away and from money that is spent', async () => {
  const lease = await claim();
  const answer = async () => {
    const response = await send(lease);
    return [response.status, reasonOf(await response.json())];
  };
  // A picture without its place, twice; both are paid for all the same.
  says = { output: JSON.stringify({ blocks: [{ ...BLOCKS[1], box: [] }] }), usage: USAGE };
  expect(await answer()).toEqual([409, 'PAGE_UNREADABLE']);
  says = failed('MODEL_TIMEOUT', Code.DEADLINE_EXCEEDED);
  expect(await answer()).toEqual([409, 'PAGE_UNREADABLE']);
  says = failed('CALLER_SPEND_LIMIT', Code.RESOURCE_EXHAUSTED);
  expect(await answer()).toEqual([429, 'READING_LIMIT']);
  says = failed('MODEL_BUSY', Code.UNAVAILABLE);
  expect(await answer()).toEqual([503, 'READER_AWAY']);
  expect(await h.keys('FILES', `${A}/read/`)).toEqual([]);
  expect(await book()).toMatchObject({ readPageCount: 0, readCostMicrousd: 1700 });
});

/** A page that is all one paragraph of these words. */
const pageOf = (text: string): Says => ({
  output: JSON.stringify({ blocks: [{ kind: 'text', text, level: 0, continued: false, box: [] }] }),
  usage: USAGE,
});
const LAMP = 'The lamp stood in the window of the tower, and nobody in the town could say who had lit it that night.';
const GATE =
  'The gate stood open to the river at noon, and somebody from the village would tell how the boat had sunk.';

const answered = async () => {
  const response = await send(await claim());
  const { blocks } = await response.json<{ blocks?: { text: string }[] }>();
  return [response.status, blocks?.[0]?.text, asked.map(({ model }) => model)];
};
const [USUAL, BETTER] = ['claude-haiku-5-5', 'claude-sonnet-5-5'];

it('reads a page of words twice, and takes it when both say the same', async () => {
  says = pageOf(LAMP);
  expect(await answered()).toEqual([200, LAMP, [USUAL, USUAL]]);
  expect(await book()).toMatchObject({ readPageCount: 1, readCostMicrousd: 1700 });
});

it('asks a better model where two readings differ, and keeps what that one says', async () => {
  says = (nth) => pageOf([LAMP, GATE, `${LAMP} So it was.`][nth - 1] ?? '');
  expect(await answered()).toEqual([200, `${LAMP} So it was.`, [USUAL, USUAL, BETTER]]);
  expect(await book()).toMatchObject({ readPageCount: 1, readCostMicrousd: 2550 });
  expect(await h.keys('FILES', `${A}/read/`)).toHaveLength(1);
});

it('asks the better model where the usual one is of no use', async () => {
  const useless = failed('MODEL_OUTPUT_LIMIT', Code.RESOURCE_EXHAUSTED);
  says = (nth) => (nth === 1 ? useless : pageOf(LAMP));
  expect(await answered()).toEqual([200, LAMP, [USUAL, BETTER]]);
  await h.state('shift', 11 * 60_000);
  asked = [];
  says = (nth) => (nth === 2 ? useless : pageOf(nth === 1 ? LAMP : GATE));
  expect((await send(await claim(), PICTURE, 2)).status).toBe(200);
  expect(asked.map(({ model }) => model)).toEqual([USUAL, USUAL, BETTER]);
});

it('keeps the first reading when the better one is of no use', async () => {
  const lease = await claim();
  says = (nth) => [pageOf(LAMP), pageOf(GATE), failed('MODEL_INVALID_ANSWER', Code.INTERNAL)][nth - 1] ?? {};
  expect(await (await send(lease)).json()).toMatchObject({ blocks: [{ text: LAMP }] });
  expect(await h.keys('FILES', `${A}/read/`)).toHaveLength(1);
  expect(await book()).toMatchObject({ readPageCount: 1, readCostMicrousd: 2 * 850 });
});

it('pays the usual model once for a page, however long the better one is away', async () => {
  const lease = await claim();
  const away = failed('MODEL_BUSY', Code.UNAVAILABLE);
  const models = () => asked.map(({ model }) => model);
  says = (nth) => (nth === 1 ? pageOf(LAMP) : away);
  expect(reasonOf(await (await send(lease)).json())).toBe('READER_AWAY');
  expect(await book()).toMatchObject({ readPageCount: 0, readCostMicrousd: 850 });
  const digest = sha256(`${sha256(PICTURE)} ${USUAL} low ${BETTER} ${String(APART)} ${readPage.digest}`);
  const key = `${A}/read/1-${digest}`;
  expect(await h.keys('FILES', `${A}/read/`)).toEqual([`${key}.draft`]);
  says = (nth) => (nth === 3 ? pageOf(GATE) : away);
  expect(reasonOf(await (await send(lease)).json())).toBe('READER_AWAY');
  expect(reasonOf(await (await send(lease)).json())).toBe('READER_AWAY');
  expect(await book()).toMatchObject({ readPageCount: 0, readCostMicrousd: 2 * 850 });
  says = pageOf(`${LAMP} So it was.`);
  expect(await (await send(lease)).json()).toMatchObject({ blocks: [{ text: `${LAMP} So it was.` }] });
  expect(models()).toEqual([USUAL, USUAL, USUAL, BETTER, BETTER, BETTER]);
  expect(await book()).toMatchObject({ readPageCount: 1, readCostMicrousd: 3 * 850 });
  expect(await h.keys('FILES', `${A}/read/`)).toEqual([`${key}.json`]);
});

it('begins anew with a page nobody could make out', async () => {
  const lease = await claim();
  const useless = failed('MODEL_INVALID_ANSWER', Code.INTERNAL);
  says = useless;
  expect(reasonOf(await (await send(lease)).json())).toBe('PAGE_UNREADABLE');
  expect(asked.map(({ model }) => model)).toEqual([USUAL, BETTER]);
  says = pageOf(LAMP);
  expect((await send(lease)).status).toBe(200);
  expect(asked.map(({ model }) => model)).toEqual([USUAL, BETTER, USUAL, USUAL]);
});

it('tells the converter how often to send a page', async () => {
  expect((await h.converter.claimBook({})).pageAttempts).toBe(2);
});

it('lets a book wait for its reader without losing a try, and ends it when the money is spent', async () => {
  for (let round = 0; round < 4; round += 1) {
    await h.converter.failBook({ lease: await claim(), cause: Cause.READER_AWAY });
    expect(await book()).toMatchObject({ state: State.WAITING });
    expect((await h.converter.claimBook({})).bookId, 'not at once').toBe('');
    await h.state('shift', 11 * 60_000);
  }
  await h.converter.failBook({ lease: await claim(), cause: Cause.READING_LIMIT });
  expect(await book()).toMatchObject({ state: State.FAILED, failure: Failure.READING_LIMIT });
});
