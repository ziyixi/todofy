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
import { addBook, ready, reasonOf, startHarness, type Harness } from './harness.ts';

const A = 'invented-book-a';
/** The head of a JPEG of 500 by 2000 pixels. */
const PICTURE = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0x07, 0xd0, 0x01, 0xf4, 1, 1, 0x11, 0]);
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
const send = (lease: string, picture: Uint8Array = PICTURE, page = 1) =>
  h.machine(`/api/convert/v1/books/${A}/pages/${String(page)}:read`, {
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
      // In thousandths of the page, and none of it past the page's end.
      { kind: 'picture', box: [100, 200, 900, 1000] },
    ],
  });
  expect(asked[0]).toMatchObject({
    model: 'claude-haiku-5-5',
    feature: 'books.read-page',
    pictures: [{ mimeType: 'image/jpeg', dataBase64: btoa(String.fromCharCode(...PICTURE)) }],
  });
  expect(asked[0]?.input).toContain('500 pixels wide and 2000 pixels high');
  await h.converter.failBook({ lease, cause: Cause.CONVERTER });
  expect(await (await send(await claim())).json()).toEqual(reading);
  expect(asked).toHaveLength(1);
  expect(await book()).toMatchObject({ readPageCount: 1, readCostMicrousd: 850 });
});

it('takes only a picture it can send on, from the converter that has the book', async () => {
  const lease = await claim();
  expect(reasonOf(await (await send('another-lease')).json())).toBe('LEASE_LOST');
  expect(reasonOf(await (await send(lease, new Uint8Array(1_500_001))).json())).toBe('BAD_REQUEST');
  expect(reasonOf(await (await send(lease, new Uint8Array(100))).json())).toBe('BAD_REQUEST');
  expect(asked).toHaveLength(0);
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

it('keeps the first reading when the better one is of no use, and none when the reader is away', async () => {
  const lease = await claim();
  says = (nth) => [pageOf(LAMP), pageOf(GATE), failed('MODEL_INVALID_ANSWER', Code.INTERNAL)][nth - 1] ?? {};
  expect(await (await send(lease)).json()).toMatchObject({ blocks: [{ text: LAMP }] });
  asked = [];
  says = (nth) => (nth === 1 ? pageOf(LAMP) : failed('MODEL_BUSY', Code.UNAVAILABLE));
  expect(reasonOf(await (await send(lease, PICTURE, 2)).json())).toBe('READER_AWAY');
  expect(await h.keys('FILES', `${A}/read/`)).toHaveLength(1);
  expect(await book()).toMatchObject({ readPageCount: 1, readCostMicrousd: 3 * 850 });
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
