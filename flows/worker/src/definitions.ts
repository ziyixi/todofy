import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { fieldsOf, method } from './catalog.ts';
import { matches, render, type Fields } from './expressions.ts';

export interface Branch {
  label: string;
  when?: string;
  steps: Step[];
}

export interface Step {
  id: string;
  title: string;
  call?: string;
  ask?: string;
  wait?: string;
  until?: string;
  every?: string;
  at_most?: string;
  switch?: Branch[];
  record?: string;
  with?: Record<string, string>;
}

export interface Definition {
  flow: string;
  title: string;
  description?: string;
  start: { assistant?: string; list?: string; subject?: string; every?: string; skip?: string; from?: string };
  /** Runs go all the way and are kept, but a step that would change another app is not carried out. */
  trial?: boolean;
  inputs?: Record<string, { title: string; kind: 'link' }>;
  limits: { runs_per_day: number; model_usd_per_30_days: number };
  about: string[];
  steps: Step[];
}
export interface Route {
  next: string;
  label: string;
  when?: string;
}
export interface Plan {
  id: string;
  text: string;
  parsed: Definition;
  steps: Map<string, Step>;
  routes: Map<string, Route[]>;
  first: string;
}

type Available = Map<string, Fields>;
/** What a task may say of a watched page. Its words, and a model's words about it, stay in the run (watch/AGENTS.md). */
const TASK_WORDS = new Set(['display_name', 'problem']);
const identifier = /^[a-z][a-z0-9_]{0,47}$/u;

export function duration(text: string): number {
  const parts = /^([1-9]\d{0,3})(m|h|d)$/u.exec(text);
  if (!parts) throw new Error('bad_duration');
  const ms = Number(parts[1]) * (parts[2] === 'm' ? 60000 : parts[2] === 'h' ? 3600000 : 86400000);
  if (ms > 86400000) throw new Error('bad_duration');
  return ms;
}

function checkInputs(step: Step, keys: string[], available: Available): void {
  const given = step.with ?? {};
  for (const key of keys) {
    if (!key.endsWith('?') && !Object.hasOwn(given, key)) throw new Error('missing_input');
  }
  const read = fieldsOf(available);
  for (const [key, template] of Object.entries(given)) {
    if (!keys.includes(key) && !keys.includes(key + '?')) throw new Error('unknown_input');
    render(template, read);
    if (['link', 'name', 'parent', 'source_uri'].includes(key)) {
      if (
        !/^\$\{(?:(?:item|steps\.[a-z][a-z0-9_]*)\.name(?: \| (?:parent|link watch|link books))?|inputs\.link)\}$/u.test(
          template,
        )
      )
        throw new Error('unsafe_destination');
    }
  }
}

function checkTaskWords(step: Step, assistant: boolean): void {
  if (assistant || step.call !== 'tasks.CreateInboxTask') return;
  for (const key of ['title', 'description']) {
    render(step.with?.[key] ?? '', (path) => {
      if (!TASK_WORDS.has(path.slice(path.lastIndexOf('.') + 1))) throw new Error('page_text_in_task');
      return '';
    });
  }
}

function checkCall(step: Step, available: Available, assistant: boolean): Fields {
  const name = step.call ?? step.wait ?? step.ask ?? '';
  const node = method(name);
  const prompt = step.ask !== undefined;
  const spendCall = node.effect === Effect.SPEND && node.spendAllowed === true;
  if (node.source) throw new Error('bad_node');
  if (prompt ? node.effect !== Effect.SPEND || spendCall : node.effect === Effect.SPEND && !(spendCall && assistant))
    throw new Error('bad_node');
  if (step.wait && node.effect !== Effect.READ) throw new Error('unsafe_wait');
  checkInputs(step, node.fields, available);
  checkTaskWords(step, assistant);
  if (step.wait) {
    if (duration(step.every ?? '') > duration(step.at_most ?? '')) throw new Error('bad_duration');
    matches(step.until ?? '', fieldsOf(new Map(available).set('answer', node.result)));
  }
  if (step.at_most) duration(step.at_most);
  return node.result;
}

function branches(step: Step, available: Available): Route[] {
  const paths = step.switch ?? [];
  if (paths.length < 2) throw new Error('missing_default');
  const read = fieldsOf(available);
  return paths.map(({ label, when, steps }, i) => {
    if (!label || !steps.length || (when === undefined) !== (i === paths.length - 1)) throw new Error('bad_branch');
    if (when !== undefined) matches(when, read);
    const next = steps[0]?.id ?? '';
    return when === undefined ? { label, next } : { label, next, when };
  });
}

/** Sibling branches start with separate copies of the preceding fields. At the join only the common fields survive. */
function sequence(plan: Plan, steps: Step[], available: Available, assistant: boolean, following = ''): void {
  for (const [index, step] of steps.entries()) {
    if (!identifier.test(step.id) || !step.title || plan.steps.has(step.id)) throw new Error('bad_step');
    const kinds = [step.call, step.ask, step.wait, step.switch, step.record].filter((kind) => kind !== undefined);
    if (kinds.length !== 1) throw new Error('bad_kind');
    plan.steps.set(step.id, step);
    const next = steps[index + 1]?.id ?? following;
    if (step.switch) {
      plan.routes.set(step.id, branches(step, available));
      for (const path of step.switch) sequence(plan, path.steps, new Map(available), assistant, next);
    } else {
      if (step.record !== undefined) render(step.record, fieldsOf(available));
      else available.set('steps.' + step.id, checkCall(step, available, assistant));
      plan.routes.set(step.id, next ? [{ next, label: '' }] : []);
    }
  }
}

function checkStart(flow: Definition): Available {
  const start = flow.start;
  const available: Available = new Map([['run', { start: 0 }]]);
  if (start.assistant) {
    if (start.list || flow.trial || flow.inputs?.['link']?.kind !== 'link') throw new Error('bad_starter');
    available.set('inputs', { link: '' });
  } else {
    const source = method(start.list ?? '');
    if (!source.source || start.every !== '5m' || !start.subject) throw new Error('bad_trigger');
    // Until its start time is agreed, a flow that starts by itself may only try: another path still does the work.
    if (start.from === undefined ? flow.trial !== true : !Number.isFinite(Date.parse(start.from)))
      throw new Error('bad_start_time');
    available.set('item', source.result);
    const read = fieldsOf(available);
    render(start.subject, read);
    if (start.skip) matches(start.skip, read);
  }
  return available;
}

export function compile(input: { id: string; text: string; parsed: unknown }): Plan {
  const parsed = input.parsed as Definition;
  const first = parsed.steps[0]?.id;
  if (!first || !identifier.test(input.id) || parsed.flow !== input.id || !parsed.title)
    throw new Error('bad_definition');
  const { runs_per_day: daily, model_usd_per_30_days: recent } = parsed.limits;
  if (!Number.isInteger(daily) || daily < 1 || !Number.isFinite(recent) || recent < 0) throw new Error('bad_limit');
  const plan: Plan = { ...input, parsed, steps: new Map(), routes: new Map(), first };
  const initial = checkStart(parsed);
  sequence(plan, parsed.steps, new Map(initial), Boolean(parsed.start.assistant));
  // The run title may use an optional result from any branch, with a fallback when that branch wasn't taken.
  for (const step of plan.steps.values()) {
    const name = step.call ?? step.ask ?? step.wait;
    if (name) initial.set('steps.' + step.id, method(name).result);
  }
  for (const template of parsed.about) render(template, fieldsOf(initial));
  return plan;
}
