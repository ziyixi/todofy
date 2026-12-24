import { expect, it } from 'vitest';
import rows from '../src/definitions.json' with { type: 'json' };
import { compile, type Definition } from '../src/definitions.ts';
import { fieldsOf, method } from '../src/catalog.ts';
import { matches, render } from '../src/expressions.ts';

function change() {
  const change = rows.find((row) => row.id === 'page_changed');
  if (!change) throw new Error('missing flow');
  return { ...change, parsed: structuredClone(change.parsed) as Definition };
}

it('compiles every checked in definition and follows both outcomes of a switch', () => {
  const plans = rows.map(compile);
  expect(new Set(plans.map((plan) => plan.id)).size).toBe(rows.length);
  const page = compile(change());
  expect(page.first).toBe('page');
  expect(page.routes.get('policy')?.map(({ next }) => next)).toEqual(['muted', 'direct', 'verdict']);
  expect(page.routes.get('tell')?.map(({ next }) => next)).toEqual(['quiet', 'notify']);
  expect(page.routes.get('quiet')).toEqual([]);
});

it('keeps the typed value of a whole expression, and inserts external text literally', () => {
  const read = fieldsOf(
    new Map([['item', { ...method('watch.ListChanges').result, summary: '${item.name}', before_context: ['a', 'b'] }]]),
  );
  expect(render('${item.before_context}', read)).toEqual(['a', 'b']);
  expect(render('X ${item.summary}', read)).toBe('X ${item.name}');
  expect(render('${item.name | parent}', read)).toBe('watches/page');
  expect(render('${item.name | link watch}', read)).toBe('https://watch.ziyixi.science/watches/page');
  expect(matches('${item.shadow == false && item.resolve_time < 1 || item.resolve_time > 8}', read)).toBe(true);
  expect(() => matches('${item.shadow == false || item.summary == "send"}', read)).toThrow('untrusted_condition');
  expect(() => render('${item.constructor}', read)).toThrow('unknown_field');
  expect(() => render('${run.start()}', read)).toThrow('bad_expression');
});

it('rejects a missing field, an external destination, unknown methods and writes in a wait', () => {
  const row = change();
  const step = row.parsed.steps[0];
  if (!step) throw new Error('setup');
  step.with = {};
  expect(() => compile(row)).toThrow('missing_input');
  step.with = { name: '${item.summary}' };
  expect(() => compile(row)).toThrow('unsafe_destination');
  step.call = 'watch.DeleteWatch';
  expect(() => compile(row)).toThrow('unknown_method');
  delete step.call;
  step.wait = 'tasks.CreateInboxTask';
  expect(() => compile(row)).toThrow('unsafe_wait');
});

it('does not expose inner results to a sibling branch or to a common continuation', () => {
  const row = change();
  const block = row.parsed.steps[1]?.switch;
  const direct = block?.[1]?.steps[0];
  if (!block || !direct) throw new Error('setup');
  row.parsed.steps.push({ id: 'later', title: 'Later', record: '${steps.direct.name}' });
  expect(() => compile(row)).toThrow('unknown_field');
  row.parsed.steps.pop();
  block[2]?.steps.push({ id: 'other', title: 'Other', record: '${steps.direct.name}' });
  expect(() => compile(row)).toThrow('unknown_field');
});

it('lets a flow that starts by itself change another app only from a start time, and else only try', () => {
  const row = change();
  delete row.parsed.start.from;
  expect(() => compile(row)).toThrow('bad_start_time');
  expect(compile({ ...row, parsed: { ...row.parsed, trial: true } }).first).toBe('page');
  row.parsed.start.from = 'soon';
  expect(() => compile(row)).toThrow('bad_start_time');
  row.parsed.start.from = '2027-01-01T00:00:00Z';
  expect(compile(row).first).toBe('page');
  const paper = rows.find((other) => other.id === 'paper');
  if (!paper) throw new Error('missing paper flow');
  expect(() => compile({ ...paper, parsed: { ...paper.parsed, trial: true } })).toThrow('bad_starter');
  // One change is one task: the two flows of Watch start at the same moment.
  const starts = rows.map(({ parsed }) => (parsed as Definition).start).filter(({ list }) => list !== undefined);
  expect(new Set(starts.map(({ from }) => from)).size).toBe(1);
});

it("keeps a page's words, and a model's words about it, out of a task", () => {
  for (const words of ['${item.summary}', '看 ${item.after_context}', '${steps.page.intent}']) {
    const row = change();
    const direct = row.parsed.steps[1]?.switch?.[1]?.steps[0];
    if (!direct?.with) throw new Error('setup');
    direct.with['description'] = words;
    expect(() => compile(row), words).toThrow('page_text_in_task');
  }
  const row = change();
  const notify = row.parsed.steps[1]?.switch?.[2]?.steps[1]?.switch?.[1]?.steps[0];
  if (!notify?.with) throw new Error('setup');
  notify.with['title'] = '${steps.verdict.reason}';
  expect(() => compile(row)).toThrow('page_text_in_task');
});

it('allows books.CreateBook only in assistant-started flows and rejects misuse of spend nodes', () => {
  const paper = rows.find((row) => row.id === 'paper');
  if (!paper) throw new Error('missing paper flow');
  const compiled = compile(paper);
  expect(compiled.first).toBe('add');
  expect(compiled.routes.get('known')?.map(({ next }) => next)).toEqual(['had', 'ready']);
  expect(compiled.routes.get('worked')?.map(({ next }) => next)).toEqual(['text', 'failed']);

  const polling = change();
  const first = polling.parsed.steps[0];
  if (!first) throw new Error('setup');
  first.call = 'books.CreateBook';
  first.with = { source_uri: '${item.name}' };
  expect(() => compile(polling)).toThrow('bad_node');

  const badAsk = { ...paper, parsed: structuredClone(paper.parsed) as Definition };
  const addStep = badAsk.parsed.steps[0];
  if (!addStep) throw new Error('setup');
  delete addStep.call;
  addStep.ask = 'books.CreateBook';
  expect(() => compile(badAsk)).toThrow('bad_node');
});
