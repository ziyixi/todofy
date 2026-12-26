import { expect, it, vi } from 'vitest';
import { HttpResponseError } from '@ziyixi/proto/http-client';
import { Code } from '../src/errors.ts';
import { executorClient, finalResponse, relayed } from '../src/executor.ts';

function stream(parts: string[]) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

it('reduces private heartbeat frames to one final JSON response', async () => {
  const result = await finalResponse(
    stream([
      'event: ready\ndata: {}\n\n',
      'event: heartbeat\ndata: {}\n\n',
      'event: result\ndata: {"output":"合成结果"}\n\n',
    ]),
  );
  expect(result.headers.get('content-type')).toContain('application/json');
  expect(await result.json()).toEqual({ output: '合成结果' });
});

it('accepts SSE CRLF boundaries split between network chunks', async () => {
  const result = await finalResponse(stream(['event: result\r', '\ndata: {"output":"synthetic"}\r', '\n\r', '\n']));
  expect(await result.json()).toEqual({ output: 'synthetic' });
});

it('converts an SSE error event frame into a 503 JSON error response', async () => {
  const result = await finalResponse(
    stream([
      'event: ready\ndata: {}\n\n',
      'event: error\ndata: {"error":{"code":503,"status":"UNAVAILABLE","message":"synthetic"}}\n\n',
    ]),
  );
  expect(result.status).toBe(503);
  expect(result.headers.get('content-type')).toContain('application/json');
  expect(await result.json()).toEqual({ error: { code: 503, status: 'UNAVAILABLE', message: 'synthetic' } });
});

it('rejects unknown SSE events and streams without a body or exceeding 16 MiB', async () => {
  await expect(finalResponse(stream(['event: unexpected\ndata: {}\n\n']))).rejects.toMatchObject({
    reason: 'MODEL_EXECUTOR_INVALID_RESPONSE',
  });
  await expect(
    finalResponse(new Response(null, { status: 200, headers: { 'content-type': 'text/event-stream' } })),
  ).rejects.toMatchObject({
    reason: 'MODEL_EXECUTOR_INVALID_RESPONSE',
  });
  const oversized = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1).fill(65));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  await expect(finalResponse(oversized)).rejects.toMatchObject({
    reason: 'MODEL_EXECUTOR_INVALID_RESPONSE',
  });
});

it('treats a stream ending without its final receipt as an unknown execution', async () => {
  await expect(finalResponse(stream(['event: ready\ndata: {}\n\n']))).rejects.toMatchObject({
    reason: 'MODEL_EXECUTOR_INTERRUPTED',
  });
});

it('treats a connection that breaks before the final receipt the same way', async () => {
  const encoder = new TextEncoder();
  const broken = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
    },
    pull: (controller) => {
      controller.error(new Error('Network connection lost.'));
    },
  });
  await expect(
    finalResponse(new Response(broken, { headers: { 'content-type': 'text/event-stream' } })),
  ).rejects.toMatchObject({ reason: 'MODEL_EXECUTOR_INTERRUPTED' });
});

type ExecutorEnv = Parameters<typeof executorClient>[0];
const configured = {
  CODEX_EXECUTOR_ORIGIN: 'https://executor.example.test',
  CODEX_ACCESS_CLIENT_ID: 'synthetic-id',
  CODEX_ACCESS_CLIENT_SECRET: 'synthetic-secret',
} as ExecutorEnv;

it('requires executor configuration and maps network failures to MODEL_EXECUTOR_UNAVAILABLE', async () => {
  expect(() => executorClient({} as ExecutorEnv)).toThrow(expect.objectContaining({ reason: 'MODEL_NOT_CONFIGURED' }));
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('network down'));
  const client = executorClient(configured, undefined, fetcher);
  await expect(client.generate({ model: 'gpt-6.1-sol', input: 'synthetic' })).rejects.toMatchObject({
    reason: 'MODEL_EXECUTOR_UNAVAILABLE',
  });
  expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe('manual');
});

it("reads an edge's error page as an executor that is away, and the executor's own Status as it is", async () => {
  const name = 'conversations/8c5859ae-bab5-4b88-a859-a8c08735bdec';
  const open = (status: number, body: string, type: string): Promise<unknown> =>
    relayed(
      executorClient(
        configured,
        undefined,
        vi
          .fn<typeof fetch>()
          .mockImplementation(() => Promise.resolve(new Response(body, { status, headers: { 'content-type': type } }))),
      ).createConversation({ name, model: 'gpt-6.1-sol' }),
    );
  for (const status of [502, 503, 530])
    await expect(open(status, '<html>Bad gateway</html>', 'text/html')).rejects.toMatchObject({
      code: Code.UNAVAILABLE,
      reason: 'MODEL_EXECUTOR_UNAVAILABLE',
    });
  const refused = {
    error: {
      code: 401,
      status: 'UNAUTHENTICATED',
      message: 'Synthetic refusal',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'MODEL_AUTH', domain: 'example.test' }],
    },
  };
  await expect(open(401, JSON.stringify(refused), 'application/json')).rejects.toMatchObject({
    code: Code.UNAUTHENTICATED,
    reason: 'MODEL_AUTH',
  });
  // A refused or redirected call is not an outage: it stays the caller's error to read.
  await expect(open(403, '<html>Forbidden</html>', 'text/html')).rejects.toBeInstanceOf(HttpResponseError);
});
