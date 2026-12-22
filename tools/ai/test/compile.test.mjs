// The compiler against Dotprompt's own renderer, and what it refuses.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Dotprompt } from 'dotprompt';

import { problems } from '../check-feature.mjs';
import { compile, needs, typescript } from '../compile.mjs';

const DATA = join(import.meta.dirname, '../../../packages/ai-kit/testdata');
const source = readFileSync(join(DATA, 'synthetic.prompt'), 'utf8');
const guide = readFileSync(join(DATA, '_guide.prompt'), 'utf8');
const cases = JSON.parse(readFileSync(join(DATA, 'render.json'), 'utf8'));
const partial = () => guide;

test('the vectors are what Dotprompt itself renders, but for the blank lines around a message', async () => {
  for (const { vars, replace, system, input } of cases) {
    const reference = new Dotprompt({ partials: { guide: replace?.guide ?? guide } });
    const { messages } = await reference.render(source, { input: vars });
    assert.deepEqual(
      messages.map(({ role, content }) => ({
        role,
        text: content
          .map((part) => part.text)
          .join('')
          .trim(),
      })),
      [...system.map(({ text }) => ({ role: 'system', text: text.trim() })), { role: 'user', text: input }],
    );
  }
});

test('the settings and both schemas are read', async () => {
  const feature = await compile(source, partial);
  const { name, caller, model, effort, timeoutMs, maxOutputTokens, attempts, exam } = feature;
  assert.deepEqual(
    { name, caller, model, effort, timeoutMs, maxOutputTokens, attempts, exam },
    {
      name: 'synthetic.answer',
      caller: 'todofy',
      model: 'claude-haiku-5-5',
      effort: 'low',
      timeoutMs: 30_000,
      maxOutputTokens: 500,
      attempts: { content: 2, timeout: 4 },
      exam: 'synthetic.answer',
    },
  );
  assert.deepEqual(feature.output.properties.answers.items, {
    type: 'object',
    properties: {
      id: { type: 'string' },
      verdict: { type: 'string', enum: ['yes', 'no'] },
      score: { type: 'number' },
      remark: { type: ['string', 'null'] },
    },
    required: ['id', 'verdict', 'score'],
    additionalProperties: false,
  });
  assert.match(typescript(feature), /^\/\/ Compiled.*\nexport const answer = \{[^]*\} as const;\n$/);
});

test('the digest is of the prompt and the output format only', async () => {
  const { digest } = await compile(source, partial);
  const changed = async (from, to) => {
    assert.ok(source.includes(from));
    return (await compile(source.replace(from, to), partial)).digest !== digest;
  };
  assert.equal(await changed('effort: low', 'effort: high'), false);
  assert.equal(await changed('Keep the ids.', 'Keep every id.'), true);
  assert.equal(await changed('score: number', 'score: integer'), true);
  assert.notEqual((await compile(source, () => 'Another guide.')).digest, digest);
});

test('what the two renderers do not implement is refused with its place', async () => {
  const refused = (from, to, message) => {
    assert.ok(source.includes(from));
    return assert.rejects(compile(source.replace(from, to), partial), { message });
  };
  await refused('{{topic}}', '{{subject}}', /^line 5 of the prompt: \{\{subject\}\} is not an input$/);
  await refused('about {{topic}}', 'here', /^input topic is never used$/);
  await refused('{{topic}}', '{{items}}{{topic}}', /items\}\} is array: text takes string, integer/);
  await refused('{{topic}}', '{{#each items}}{{topic}}{{/each}}', /build \{\{#each\}\} in the application/);
  await refused(' Say no when unsure.', ' No.{{else}} Yes.', /without else/);
  await refused('{{topic}}', '{{json topic indent=2}}', /takes no arguments here/);
  await refused('{{role "user"}}', '{{role "model"}}', /role takes system or user/);
  await refused('{{role "user"}}', '', /one \{\{role "user"\}\} message, the last/);
  await refused(
    'answers(array):',
    'type: object\n    minProperties: 1\n    properties:',
    /schema keyword minProperties is not supported/,
  );
  await refused('effort: low', 'effort: huge', /config\.effort is one of/);
  await refused('content: 2, ', '', /ai\.attempts says/);
  await refused('model: ', 'model: [', /front matter is not valid YAML/);
  await assert.rejects(
    compile(source, () => 'Hello {{name}}'),
    /partial guide is plain text/,
  );
});

test('a service must wait for the Router longer than the model may take, and never repeat a paid call', async () => {
  const { timeoutMs } = await compile(source, partial);
  const [router] = needs({ timeoutMs }).dependencies;
  assert.ok(router.attempt_ms > timeoutMs && router.deadline_ms >= router.attempt_ms);
  assert.equal(router.attempts, 1);
});

test('a release needs an allowed model and a passed exam of exactly this prompt, model and effort', async () => {
  const feature = await compile(source, partial);
  const callers = { todofy: { generate: ['claude-haiku-5-5'] } };
  const card = {
    feature: 'synthetic.answer',
    prompt_sha256: feature.digest,
    model: 'claude-haiku-5-5',
    effort: 'low',
    passed: true,
  };
  assert.deepEqual(problems(feature, callers, [{ ...card, effort: 'high' }, card]), []);
  assert.deepEqual(problems(feature, callers, null), []);
  assert.match(problems(feature, { todofy: { generate: [] } }, [card]).join(), /may not call claude-haiku-5-5/);
  assert.match(problems(feature, callers, [{ ...card, prompt_sha256: '0' }]).join(), /no exam of this prompt/);
  assert.match(
    problems(feature, callers, [{ ...card, model: 'x' }]).join(),
    /no exam of claude-haiku-5-5 at effort low/,
  );
  assert.match(problems(feature, callers, [{ ...card, passed: false }]).join(), /did not pass/);
});
