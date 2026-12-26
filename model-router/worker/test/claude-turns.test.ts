import { describe, expect, it, vi } from 'vitest';
import type { ProviderContext } from '../src/types.ts';
import { routeFor } from '../src/catalog.ts';
import {
  advanceClaudeBatch,
  cancelClaudeBatch,
  generateClaude as invokeClaude,
  submitClaudeBatch,
  type ClaudeHistory,
  type ClaudeTurn,
} from '../src/providers/claude.ts';
import { claudeMessage, config, context, createInstruction, event, schema } from './provider-fixtures.ts';

/** One streamed Messages response built from whole content blocks, the way the API sends server tool turns. */
function blockStream(
  content: Record<string, unknown>[],
  stop = 'end_turn',
  usage: Record<string, unknown> = {},
): Response {
  const chunks = [
    event('message_start', {
      type: 'message_start',
      message: {
        ...claudeMessage(),
        model: 'claude-sonnet-5-5',
        content: [],
        usage: { input_tokens: 1000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }),
  ];
  content.forEach((block, index) => {
    if (block['type'] === 'text') {
      chunks.push(
        event('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }),
      );
      chunks.push(
        event('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: block['text'] },
        }),
      );
    } else if (block['type'] === 'server_tool_use') {
      chunks.push(
        event('content_block_start', { type: 'content_block_start', index, content_block: { ...block, input: {} } }),
      );
      chunks.push(
        event('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block['input']) },
        }),
      );
    } else {
      chunks.push(event('content_block_start', { type: 'content_block_start', index, content_block: block }));
    }
    chunks.push(event('content_block_stop', { type: 'content_block_stop', index }));
  });
  chunks.push(
    event('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 200, ...usage },
    }),
  );
  chunks.push(event('message_stop', { type: 'message_stop' }));
  return new Response(chunks.join(''), { headers: { 'content-type': 'text/event-stream' } });
}

function bodyOf(fetcher: typeof fetch, call: number): Record<string, unknown> {
  const body = vi.mocked(fetcher).mock.calls[call]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('expected a synthetic JSON request');
  return JSON.parse(body) as Record<string, unknown>;
}

function sonnet(fetcher: typeof fetch): ProviderContext {
  return {
    ...context('anthropic', fetcher),
    caller: 'newsletter',
    route: routeFor('claude-sonnet-5-5'),
    deadlineMs: Date.now() + 900_000,
  };
}

const search = {
  type: 'server_tool_use',
  id: 'srvtoolu_search',
  name: 'web_search',
  input: { query: 'synthetic query' },
};
const searchResult = {
  type: 'web_search_tool_result',
  tool_use_id: 'srvtoolu_search',
  content: [
    {
      type: 'web_search_result',
      url: 'https://synthetic.example/listed',
      title: 'Synthetic',
      encrypted_content: 'synthetic',
      page_age: null,
    },
  ],
};
const fetchUse = {
  type: 'server_tool_use',
  id: 'srvtoolu_fetch',
  name: 'web_fetch',
  input: { url: 'https://synthetic.example/listed' },
};
const fetchResult = {
  type: 'web_fetch_tool_result',
  tool_use_id: 'srvtoolu_fetch',
  content: {
    type: 'web_fetch_result',
    url: 'https://synthetic.example/final',
    retrieved_at: '2026-12-04T00:00:00Z',
    content: {
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: 'synthetic page' },
      title: 'Synthetic',
    },
  },
};
const failedFetch = {
  type: 'web_fetch_tool_result',
  tool_use_id: 'srvtoolu_failed',
  content: { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' },
};
const failedFetchUse = {
  type: 'server_tool_use',
  id: 'srvtoolu_failed',
  name: 'web_fetch',
  input: { url: 'https://synthetic.example/blocked' },
};

describe('Claude conversations', () => {
  it('sends web tools, keeps history and reports searched and fetched pages', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        blockStream(
          [
            { type: 'thinking', thinking: 'synthetic plan', signature: 'synthetic-signature' },
            search,
            searchResult,
            fetchUse,
            fetchResult,
            failedFetchUse,
            failedFetch,
            { type: 'text', text: 'Narration before the answer.' },
            { type: 'text', text: '```json\n[{"value":"synthetic"}]\n```' },
          ],
          'end_turn',
          { server_tool_use: { web_search_requests: 1, web_fetch_requests: 2 } },
        ),
      );
    const history: ClaudeHistory = { messages: [] };
    const result = await invokeClaude(
      {
        ...config({
          model: 'claude-sonnet-5-5',
          instructions: [createInstruction('stable synthetic instructions', true)],
          outputSchemaJson: JSON.stringify(schema),
        }),
        input: 'synthetic task',
      },
      sonnet(fetcher),
      { history, webResearch: true },
    );
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('[{"value":"synthetic"}]');
    expect(result.observations).toEqual({
      searched: true,
      openedUrls: ['https://synthetic.example/listed', 'https://synthetic.example/final'],
    });
    // $2/M input, $10/M output and $10 per thousand searches.
    expect(result.usage.estimatedCostMicrousd).toBe(2000 + 2000 + 10_000);
    const body = bodyOf(fetcher, 0);
    expect(body['stream']).toBe(true);
    expect(body['cache_control']).toEqual({ type: 'ephemeral' });
    expect(body['thinking']).toBeUndefined();
    expect((body['tools'] as { name: string }[]).map((tool) => tool.name)).toEqual(['web_search', 'web_fetch']);
    expect(JSON.stringify(body['system'])).toContain('web_fetch with that exact URL');
    expect(body['output_config']).toMatchObject({ effort: 'medium', format: { type: 'json_schema' } });
    expect(result.history?.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(history.messages).toEqual([]);
    expect(JSON.stringify(result.history)).not.toContain('__json_buf');
    expect((result.history?.messages[1]?.content as { type: string }[]).map((block) => block.type)).toContain(
      'web_fetch_tool_result',
    );
  });

  it.each([
    ['[{"value":"synthetic"}]}\n]', '[{"value":"synthetic"}]'],
    ['[{"value":"brace } and \\" quote"}]}', '[{"value":"brace } and \\" quote"}]'],
    ['[{"value":"one"}] [{"value":"two"}]', '[{"value":"one"}] [{"value":"two"}]'],
  ])('keeps only a complete answer followed by stray closing brackets: %s', async (text, output) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(blockStream([{ type: 'text', text }], 'end_turn'));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify(schema) }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: false },
    );
    expect(result.output).toBe(output);
  });

  it('prices cache writes a streamed tool loop added after message_start', async () => {
    const chunks = [
      event('message_start', {
        type: 'message_start',
        message: {
          ...claudeMessage(),
          model: 'claude-sonnet-5-5',
          content: [],
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_creation_input_tokens: 1000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 },
          },
        },
      }),
      event('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '[]' },
      }),
      event('content_block_stop', { type: 'content_block_stop', index: 0 }),
      event('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: {
          output_tokens: 100,
          input_tokens: 20,
          cache_creation_input_tokens: 3000,
          cache_read_input_tokens: 2000,
        },
      }),
      event('message_stop', { type: 'message_stop' }),
    ];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(chunks.join(''), { headers: { 'content-type': 'text/event-stream' } }));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.usage).toMatchObject({
      inputTokens: 5020,
      cachedInputTokens: 2000,
      cacheWriteTokens: 3000,
      outputTokens: 100,
    });
    // 20 x $2 + 2,000 x $0.10 + 3,000 x $2.50 (5-minute writes) + 100 x $10, per million tokens.
    expect(result.usage.estimatedCostMicrousd).toBe(40 + 200 + 7500 + 1000);
  });

  it('sends earlier turns back unchanged and appends the new one', async () => {
    const earlier: ClaudeHistory = {
      messages: [
        { role: 'user', content: 'first synthetic turn' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'kept', signature: 'kept-signature' },
            { type: 'text', text: '{"a":1}' },
          ],
        },
      ],
      unconstrained: true,
      container: 'container_synthetic',
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(blockStream([{ type: 'text', text: 'Here: {"value":"second"} done' }]));
    const result = await invokeClaude(
      {
        ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify({ type: 'object' }) }),
        input: 'second synthetic turn',
      },
      sonnet(fetcher),
      { history: earlier, webResearch: false },
    );
    const body = bodyOf(fetcher, 0);
    expect(body['messages']).toEqual([...earlier.messages, { role: 'user', content: 'second synthetic turn' }]);
    expect(body['container']).toBe('container_synthetic');
    expect(body['tools']).toBeUndefined();
    expect(body['output_config']).toEqual({ effort: 'medium' });
    expect(JSON.stringify(body['system'])).toContain('exactly one JSON value');
    expect(result.output).toBe('{"value":"second"}');
    expect(result.history).toMatchObject({ unconstrained: true, container: 'container_synthetic' });
    expect(result.history?.messages).toHaveLength(4);
  });

  it('resumes a paused turn into the same assistant message and adds up every request', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        blockStream([search, searchResult], 'pause_turn', { server_tool_use: { web_search_requests: 1 } }),
      )
      .mockResolvedValueOnce(blockStream([fetchUse, fetchResult, { type: 'text', text: '[]' }]));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify(schema) }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    const resumed = bodyOf(fetcher, 1)['messages'] as { role: string }[];
    expect(resumed.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(result.output).toBe('[]');
    expect(result.usage).toMatchObject({ inputTokens: 2000, outputTokens: 400 });
    expect(result.usage.estimatedCostMicrousd).toBe(2 * (2000 + 2000) + 10_000);
    expect(result.observations).toEqual({
      searched: true,
      openedUrls: ['https://synthetic.example/listed', 'https://synthetic.example/final'],
    });
    const assistant = result.history?.messages[1]?.content as { type: string }[];
    expect(result.history?.messages).toHaveLength(2);
    expect(assistant.map((block) => block.type)).toEqual([
      'server_tool_use',
      'web_search_tool_result',
      'server_tool_use',
      'web_fetch_tool_result',
      'text',
    ]);
  });

  it('prices only the searches the response completed, not a larger reported count', async () => {
    const failedSearch = {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtoolu_search_failed',
      content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        blockStream([search, searchResult, failedSearch], 'pause_turn', {
          server_tool_use: { web_search_requests: 2 },
        }),
      )
      .mockResolvedValueOnce(
        blockStream([{ type: 'text', text: '[]' }], 'end_turn', { server_tool_use: { web_search_requests: 2 } }),
      );
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify(schema) }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.output).toBe('[]');
    // One completed search in the first response, none in the resumed one: tokens of both requests plus one search.
    expect(result.usage.estimatedCostMicrousd).toBe(2 * (2000 + 2000) + 10_000);
  });

  it('asks for JSON in the instructions when the API will not constrain a research context', async () => {
    const rejected = Response.json(
      { type: 'error', error: { type: 'invalid_request_error', message: 'synthetic incompatible format' } },
      { status: 400 },
    );
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rejected)
      .mockResolvedValueOnce(blockStream([{ type: 'text', text: '[]' }]));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5', outputSchemaJson: JSON.stringify(schema) }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(bodyOf(fetcher, 0)['output_config']).toMatchObject({ format: { type: 'json_schema' } });
    expect(bodyOf(fetcher, 1)['output_config']).toEqual({ effort: 'medium' });
    expect(result.output).toBe('[]');
    expect(result.history?.unconstrained).toBe(true);
  });

  it('keeps the first request’s usage when continuing a paused turn fails', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(blockStream([search, searchResult], 'pause_turn'))
      .mockImplementation(() =>
        Promise.resolve(
          Response.json(
            { type: 'error', error: { type: 'invalid_request_error', message: 'synthetic' } },
            { status: 400 },
          ),
        ),
      );
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'Synthetic continuation' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.error).toBeDefined();
    expect(result.usage).toMatchObject({ inputTokens: 1000, outputTokens: 200 });
    expect(result.history).toBeUndefined();
  });

  it('does not save a failed turn into the history', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'synthetic' } }, { status: 529 }),
      );
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.error).toBeDefined();
    expect(result.history).toBeUndefined();
    const cut = vi
      .fn<typeof fetch>()
      .mockResolvedValue(blockStream([{ type: 'text', text: '{"partial' }], 'max_tokens'));
    const limited = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'synthetic task' },
      sonnet(cut),
      { history: { messages: [] }, webResearch: false },
    );
    expect(limited.error?.reason).toBe('MODEL_OUTPUT_LIMIT');
    expect(limited.history).toBeUndefined();
  });

  it('stops after too many pauses instead of looping', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(blockStream([search, searchResult], 'pause_turn')));
    const result = await invokeClaude(
      { ...config({ model: 'claude-sonnet-5-5' }), input: 'synthetic task' },
      sonnet(fetcher),
      { history: { messages: [] }, webResearch: true },
    );
    expect(result.error?.message).toBe('claude_incomplete');
    expect(fetcher).toHaveBeenCalledTimes(8);
    expect(result.usage.inputTokens).toBe(8000);
  });
});

/** A synthetic Message Batches API: each ended batch answers the next queued result, the others stay in progress. */
function batchApi(results: Record<string, unknown>[], options: { inProgress?: number; failCheck?: number } = {}) {
  const created: Record<string, unknown>[] = [];
  const cancelled: string[] = [];
  let checksInProgress = options.inProgress ?? 0;
  let failedChecks = options.failCheck ?? 0;
  const batch = (id: string, status: string) => ({
    id,
    type: 'message_batch',
    processing_status: status,
    request_counts: {},
    created_at: '2026-12-10T00:00:00Z',
    ended_at: null,
    expires_at: '2026-12-11T00:00:00Z',
    archived_at: null,
    cancel_initiated_at: null,
    results_url: status === 'ended' ? `https://api.anthropic.com/v1/messages/batches/${id}/results` : null,
  });
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (new Headers(init?.headers).get('authorization') !== 'Bearer synthetic-claude-key')
      return Promise.resolve(
        Response.json(
          { type: 'error', error: { type: 'authentication_error', message: 'synthetic' } },
          { status: 401 },
        ),
      );
    const path = url.pathname;
    if (init?.method === 'POST' && path === '/v1/messages/batches') {
      created.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return Promise.resolve(Response.json(batch(`msgbatch_${String(created.length)}`, 'in_progress')));
    }
    const cancel = /^\/v1\/messages\/batches\/([^/]+)\/cancel$/.exec(path);
    if (cancel?.[1]) {
      cancelled.push(cancel[1]);
      return Promise.resolve(Response.json(batch(cancel[1], 'canceling')));
    }
    const resultsPath = /^\/v1\/messages\/batches\/([^/]+)\/results$/.exec(path);
    if (resultsPath) {
      const result = results.shift();
      return Promise.resolve(
        new Response(result ? `${JSON.stringify({ custom_id: 'turn', result })}\n` : '', {
          headers: { 'content-type': 'application/binary' },
        }),
      );
    }
    const retrieve = /^\/v1\/messages\/batches\/([^/]+)$/.exec(path);
    if (retrieve?.[1]) {
      if (failedChecks > 0) {
        failedChecks -= 1;
        return Promise.resolve(
          Response.json({ type: 'error', error: { type: 'api_error', message: 'synthetic' } }, { status: 500 }),
        );
      }
      if (checksInProgress > 0) {
        checksInProgress -= 1;
        return Promise.resolve(Response.json(batch(retrieve[1], 'in_progress')));
      }
      return Promise.resolve(Response.json(batch(retrieve[1], 'ended')));
    }
    return Promise.resolve(
      Response.json({ type: 'error', error: { type: 'not_found_error', message: 'synthetic' } }, { status: 404 }),
    );
  });
  return { fetcher, created, cancelled };
}

function batchMessage(content: Record<string, unknown>[], stop = 'end_turn', usage: Record<string, unknown> = {}) {
  return {
    type: 'succeeded',
    message: {
      id: 'msg_batch_synthetic',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage: {
        input_tokens: 1000,
        output_tokens: 100,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        ...usage,
      },
    },
  };
}

const batchRequest = () => ({
  ...config({
    model: 'claude-sonnet-5-5',
    instructions: [createInstruction('stable synthetic instructions', true)],
    outputSchemaJson: JSON.stringify(schema),
  }),
  input: 'synthetic task',
});
function paramsOf(
  created: Record<string, unknown>[],
  index: number,
): { custom_id: string; params: Record<string, unknown> } {
  const request = (
    created[index]?.['requests'] as { custom_id: string; params: Record<string, unknown> }[] | undefined
  )?.[0];
  if (request === undefined) throw new Error('expected a synthetic batch request');
  return request;
}

async function runBatch(
  fetcher: typeof fetch,
  conversation = { history: { messages: [] } as ClaudeHistory, webResearch: true },
) {
  let step = await submitClaudeBatch(batchRequest(), sonnet(fetcher), conversation);
  for (let check = 0; check < 20; check++) {
    if ('result' in step) return step.result;
    const next = await advanceClaudeBatch(
      batchRequest(),
      sonnet(fetcher),
      conversation,
      'batchId' in step ? step.batchId : '',
      step.turn,
    );
    if (!('running' in next)) step = next;
  }
  throw new Error('the synthetic batch did not end');
}

describe('Claude batch turns', () => {
  it('submits the streamed request body as one batch request and reads its result at half the token price', async () => {
    const api = batchApi(
      [
        batchMessage(
          [search, searchResult, fetchUse, fetchResult, { type: 'text', text: '[{"value":"synthetic"}]' }],
          'end_turn',
          { server_tool_use: { web_search_requests: 1 } },
        ),
      ],
      { inProgress: 1 },
    );
    const step = await submitClaudeBatch(batchRequest(), sonnet(api.fetcher), {
      history: { messages: [] },
      webResearch: true,
    });
    expect(step).toMatchObject({ batchId: 'msgbatch_1' });
    const request = paramsOf(api.created, 0);
    expect(request.custom_id).toBe('turn');
    expect(request.params['stream']).toBeUndefined();
    expect(request.params['cache_control']).toEqual({ type: 'ephemeral' });
    expect((request.params['tools'] as { name: string }[]).map((tool) => tool.name)).toEqual([
      'web_search',
      'web_fetch',
    ]);
    expect(request.params['output_config']).toMatchObject({ effort: 'medium', format: { type: 'json_schema' } });
    expect(request.params['messages']).toEqual([{ role: 'user', content: 'synthetic task' }]);
    if (!('turn' in step)) throw new Error('expected a submitted turn');
    // The turn is kept between checks as plain data.
    const kept = JSON.parse(JSON.stringify(step.turn)) as ClaudeTurn;
    expect(
      await advanceClaudeBatch(
        batchRequest(),
        sonnet(api.fetcher),
        { history: { messages: [] }, webResearch: true },
        step.batchId,
        kept,
      ),
    ).toEqual({ running: true });
    const ended = await advanceClaudeBatch(
      batchRequest(),
      sonnet(api.fetcher),
      { history: { messages: [] }, webResearch: true },
      step.batchId,
      kept,
    );
    if (!('result' in ended)) throw new Error('expected an ended turn');
    expect(ended.result.error).toBeUndefined();
    expect(ended.result.output).toBe('[{"value":"synthetic"}]');
    expect(ended.result.observations).toEqual({
      searched: true,
      openedUrls: ['https://synthetic.example/listed', 'https://synthetic.example/final'],
    });
    // Half of $2/M input and $10/M output; the $10 per thousand search fee stays whole.
    expect(ended.result.usage.estimatedCostMicrousd).toBe((2000 + 1000) / 2 + 10_000);
    expect(ended.result.history?.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
  });

  it('continues a paused turn in a new batch with the paused blocks', async () => {
    const api = batchApi([
      batchMessage([search, searchResult], 'pause_turn'),
      batchMessage([{ type: 'text', text: '[]' }]),
    ]);
    const result = await runBatch(api.fetcher);
    expect(api.created).toHaveLength(2);
    expect((paramsOf(api.created, 1).params['messages'] as { role: string }[]).map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ]);
    expect(result.output).toBe('[]');
    expect(result.usage).toMatchObject({ inputTokens: 2000, outputTokens: 200 });
    expect((result.history?.messages[1]?.content as { type: string }[]).map((block) => block.type)).toEqual([
      'server_tool_use',
      'web_search_tool_result',
      'text',
    ]);
  });

  it('asks for JSON in the instructions when the batch request could not constrain a first turn', async () => {
    const api = batchApi([
      {
        type: 'errored',
        error: { type: 'error', error: { type: 'invalid_request_error', message: 'synthetic incompatible format' } },
      },
      batchMessage([{ type: 'text', text: '[]' }]),
    ]);
    const result = await runBatch(api.fetcher);
    expect(api.created).toHaveLength(2);
    expect(paramsOf(api.created, 0).params['output_config']).toMatchObject({ format: { type: 'json_schema' } });
    expect(paramsOf(api.created, 1).params['output_config']).toEqual({ effort: 'medium' });
    expect(JSON.stringify(paramsOf(api.created, 1).params['system'])).toContain('exactly one JSON value');
    expect(result.output).toBe('[]');
    expect(result.history?.unconstrained).toBe(true);
  });

  it.each([
    [{ type: 'canceled' }, 1, 'claude_cancelled'],
    [{ type: 'expired' }, 4, 'claude_batch_expired'],
    [
      { type: 'errored', error: { type: 'error', error: { type: 'overloaded_error', message: 'synthetic' } } },
      14,
      'claude_http_529',
    ],
    [
      {
        type: 'errored',
        error: {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' },
        },
      },
      8,
      'claude_spend_limit',
    ],
  ])('maps an ended request that did not succeed: %j', async (outcome, code, message) => {
    const api = batchApi([outcome]);
    const result = await runBatch(api.fetcher, {
      history: {
        messages: [
          { role: 'user', content: 'earlier' },
          { role: 'assistant', content: [] },
        ],
      },
      webResearch: true,
    });
    expect(result.error).toMatchObject({ code, message });
    expect(result.history).toBeUndefined();
    expect(api.created).toHaveLength(1);
  });

  it('keeps the turn with the provider when a check fails for a while', async () => {
    const api = batchApi([batchMessage([{ type: 'text', text: '[]' }])], { failCheck: 1 });
    const step = await submitClaudeBatch(batchRequest(), sonnet(api.fetcher), {
      history: { messages: [] },
      webResearch: false,
    });
    if (!('turn' in step)) throw new Error('expected a submitted turn');
    expect(
      await advanceClaudeBatch(
        batchRequest(),
        sonnet(api.fetcher),
        { history: { messages: [] }, webResearch: false },
        step.batchId,
        step.turn,
      ),
    ).toEqual({ running: true });
    const ended = await advanceClaudeBatch(
      batchRequest(),
      sonnet(api.fetcher),
      { history: { messages: [] }, webResearch: false },
      step.batchId,
      step.turn,
    );
    expect(ended).toMatchObject({ result: { output: '[]' } });
  });

  it('reports a refused submission without a batch and cancels a submitted one', async () => {
    const refused = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' },
        },
        { status: 400 },
      ),
    );
    const step = await submitClaudeBatch(batchRequest(), sonnet(refused), {
      history: {
        messages: [
          { role: 'user', content: 'earlier' },
          { role: 'assistant', content: [] },
        ],
      },
      webResearch: true,
    });
    expect(step).toMatchObject({
      result: { error: { code: 8, reason: 'MODEL_SPEND_LIMIT' }, usage: { available: true, estimatedCostMicrousd: 0 } },
    });
    const api = batchApi([]);
    await cancelClaudeBatch(sonnet(api.fetcher), 'msgbatch_synthetic');
    expect(api.cancelled).toEqual(['msgbatch_synthetic']);
  });
});
