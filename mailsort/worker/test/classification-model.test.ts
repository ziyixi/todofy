import { describe, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { GenerateRequestSchema, GenerationSchema } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { classify } from '../ai/classify.ts';
import { classifyEmails } from '../src/classification-model.ts';
import { CLASSIFIER_MODELS } from '../src/classifier-config.ts';

const EMAIL = {
  id: 'synthetic-a',
  subject: '合成汇总',
  sender: '[address]',
  received_at: '2026-10-01T00:00:00Z',
  evaluated_at: '2026-10-01T01:00:00Z',
  time_zone: 'America/Los_Angeles',
  body: '合成数据。',
  body_truncated: false,
};
const EMAILS = [EMAIL];
const PROMPT = { basePrompt: 'Synthetic base instructions.\n', personalRules: 'Synthetic personal rules.' };
const ITEMS = [{ id: 'synthetic-a', bucket: 'P3', reason: '合成汇总适合周末核对。' }];

/** A Router that answers these items; what every other answer or failure means is packages/ai-kit's own test. */
function binding(items: unknown = ITEMS) {
  return {
    fetch: vi.fn(async (request: Request) => {
      const { model } = fromWire(GenerateRequestSchema, await request.clone().json()).message;
      const answer = { name: 'requests/synthetic', model, output: JSON.stringify({ items }) };
      return Response.json(toWire(GenerationSchema, create(GenerationSchema, answer)));
    }),
  };
}

async function sent(router: ReturnType<typeof binding>) {
  return fromWire(GenerateRequestSchema, await router.fetch.mock.calls[0]?.[0].clone().json()).message;
}

describe('Mailsort Model Router calls', () => {
  it.each(['claude', 'codex'] as const)('asks the default %s model with the saved texts', async (provider) => {
    const router = binding();
    const answer = await classifyEmails(router, provider, EMAILS, PROMPT);
    const request = await sent(router);
    expect(request).toMatchObject({
      model: CLASSIFIER_MODELS[provider],
      effort: 'medium',
      maxOutputTokens: 0,
      allowFallback: false,
      input: JSON.stringify({ emails: EMAILS }),
      outputSchemaJson: JSON.stringify(classify.output),
    });
    // Never a cache hint: a cache write costs more than the rare reuse between batches saves.
    expect(request.instructions.map(({ text, cache }) => ({ text, cache }))).toEqual([
      { text: PROMPT.basePrompt, cache: false },
      { text: PROMPT.personalRules, cache: false },
    ]);
    expect(answer).toMatchObject({ model: CLASSIFIER_MODELS[provider], output: { items: ITEMS } });
  });

  it('sends the saved model and effort, and drops blank personal rules', async () => {
    const router = binding();
    await classifyEmails(
      router,
      'openai',
      EMAILS,
      { ...PROMPT, personalRules: ' \n' },
      { classificationModel: 'openai/gpt-6.1-sol', classificationEffort: 'high' },
    );
    const request = await sent(router);
    expect(request).toMatchObject({ model: 'openai/gpt-6.1-sol', effort: 'high' });
    expect(request.instructions.map((block) => block.text)).toEqual([PROMPT.basePrompt]);
  });

  it('explains Gmail’s Spam folder only to a batch with spam-rescue mail', async () => {
    const router = binding();
    await classifyEmails(router, 'claude', [{ ...EMAIL, gmail_spam: true }], PROMPT);
    const { instructions } = await sent(router);
    expect(instructions).toHaveLength(3);
    expect(instructions[2]?.text).toMatch(/^An email with "gmail_spam": true is one .* keeps it in Spam\.$/);
  });

  it.each([
    ['a missing mail', []],
    ['a foreign mail', [{ ...ITEMS[0], id: 'foreign-id' }]],
    ['an unknown queue', [{ ...ITEMS[0], bucket: 'P5' }]],
  ])('refuses an answer with %s', async (_case, items) => {
    await expect(classifyEmails(binding(items), 'codex', EMAILS, PROMPT)).rejects.toMatchObject({
      kind: 'content',
      code: 'bad_answer',
    });
  });

  it.each([
    ['an empty batch', [], PROMPT],
    ['a repeated mail', [...EMAILS, ...EMAILS], PROMPT],
    ['an empty saved prompt', EMAILS, { ...PROMPT, basePrompt: ' ' }],
  ])('holds %s like a configuration failure and sends nothing', async (_case, emails, prompt) => {
    const router = binding();
    await expect(classifyEmails(router, 'claude', emails, prompt)).rejects.toMatchObject({ kind: 'configuration' });
    expect(router.fetch).not.toHaveBeenCalled();
  });
});
