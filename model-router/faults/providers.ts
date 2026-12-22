/** The model providers and the Codex gateway as the Router's fault tests see them: one address each, and one good answer. */
import { ModelService, type Generation } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { replyHttp, type Action, type RunningService, type ServiceTestContext } from '@ziyixi/service-test';

type Context = Pick<ServiceTestContext, 'mockHost' | 'mockRoute'>;
export type Route = ReturnType<ServiceTestContext['mockHost']>;

export interface Provider {
  readonly model: string;
  readonly route: (context: Context) => Route;
  /** It says "fine". */
  readonly fine: Action;
}

const json = (body: unknown): Action =>
  replyHttp(200, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' });
const events = (...list: { readonly type: string; readonly data: object }[]): Action =>
  replyHttp(200, list.map(({ type, data }) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    'content-type': 'text/event-stream',
  });
const claudeEvent = (type: string, data: object) => ({ type, data: { type, ...data } });

const claudeMessage = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content: [{ type: 'text', text: 'fine' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
};

export const claude: Provider = {
  model: claudeMessage.model,
  route: ({ mockHost }) => mockHost('https://api.anthropic.com', 'POST', '/v1/messages'),
  fine: json(claudeMessage),
};

/** Claude's answer to a call that may take longer than two minutes: the Router asks for that one as a stream. */
export const claudeStream: Action = events(
  claudeEvent('message_start', { message: { ...claudeMessage, content: [], stop_reason: null } }),
  claudeEvent('content_block_start', { index: 0, content_block: { type: 'text', text: 'fine' } }),
  claudeEvent('content_block_stop', { index: 0 }),
  claudeEvent('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 100 } }),
  claudeEvent('message_stop', {}),
);

export const openai: Provider = {
  model: 'openai/gpt-6-luna',
  route: ({ mockHost }) => mockHost('https://api.openai.com', 'POST', '/v1/responses'),
  fine: json({
    model: 'gpt-6-luna',
    status: 'completed',
    service_tier: 'default',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fine' }] }],
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      total_tokens: 150,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  }),
};

export const gemini: Provider = {
  model: 'gemini-3.5-flash-lite',
  route: ({ mockHost }) =>
    mockHost(
      'https://generativelanguage.googleapis.com',
      'POST',
      '/v1beta/models/gemini-3.5-flash-lite:generateContent',
    ),
  fine: json({
    modelVersion: 'gemini-3.5-flash-lite',
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'fine' }] } }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
  }),
};

/** The gateway in front of the Codex subscription, on the VPS. */
export const codex: Provider = {
  model: 'gpt-6.2-sol',
  route: ({ mockRoute }) => mockRoute('codex_gateway', 'POST', '/api/codex/v1/model/generations:generate'),
  fine: events(
    { type: 'ready', data: {} },
    {
      type: 'result',
      data: {
        name: 'requests/2f1f3b52-7d0e-4e2b-9b57-1d0b0f7a5c11',
        model: 'gpt-6.2-sol',
        output: 'fine',
        usage: { available: true, input_tokens: 14, output_tokens: 5, billing_kind: 'subscription' },
      },
    },
  ),
};

/** One question from the owner's console, which may use every model. */
export function ask(service: RunningService, { model }: Provider, timeoutMs = 110_000): Promise<Generation> {
  return service.client(ModelService).generate({ model, input: 'Are you there?', timeoutMs });
}
