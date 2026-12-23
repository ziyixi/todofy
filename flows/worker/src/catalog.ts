/** The finite wire vocabulary visible to flow files. Only results of these calls enter the template scope. */
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import type { Fields, Resolve } from './expressions.ts';

const page = {
  name: 'watches/page',
  display_name: '',
  intent: '',
  has_intent: false,
  notify_policy: 'none',
  broken: false,
  failure_start_time: 0,
  problem: '',
  shadow: false,
};
const change = {
  name: 'watches/page/changes/one',
  watch_display_name: '',
  shadow: false,
  resolve_time: 0,
  summary: '',
  before_context: [],
  after_context: [],
  context_available: false,
  context_truncated: false,
};
const book = { name: 'books/b', title: '', state: 'ready', create_time: 0 };
type Method = { fields: string[]; result: Fields; effect: Effect; source?: boolean; spendAllowed?: boolean };

export const methods: Readonly<Record<string, Method>> = {
  'watch.ListWatches': { fields: [], result: page, effect: Effect.READ, source: true },
  'watch.ListChanges': { fields: [], result: change, effect: Effect.READ, source: true },
  'watch.GetWatch': { fields: ['name'], result: page, effect: Effect.READ },
  'watch.GetChange': { fields: ['name'], result: change, effect: Effect.READ },
  'books.CreateBook': { fields: ['source_uri'], result: book, effect: Effect.SPEND, spendAllowed: true },
  'books.GetBook': { fields: ['name'], result: book, effect: Effect.READ },
  'books.ListPassages': { fields: ['parent'], result: { passages: [] }, effect: Effect.READ },
  'tasks.CreateInboxTask': { fields: ['title', 'description?', 'link'], result: { name: '' }, effect: Effect.CHANGE },
  'paper-summary': { fields: ['title', 'text'], result: { text: '' }, effect: Effect.SPEND },
  'worth-a-look': {
    fields: ['title', 'intent', 'before', 'after'],
    result: { decision: 'unknown', reason: '' },
    effect: Effect.SPEND,
  },
};

export function method(name: string): Method {
  const known = methods[name];
  if (!Object.hasOwn(methods, name) || !known) throw new Error('unknown_method');
  return known;
}

const safe = new Set([
  'name',
  'decision',
  'state',
  'notify_policy',
  'broken',
  'has_intent',
  'shadow',
  'create_time',
  'start',
  'failure_start_time',
  'resolve_time',
  'context_truncated',
  'context_available',
]);

/** Check branches against fields in scope. Never branch on a page, passage, link or model-written text. */
export function fieldsOf(visible: ReadonlyMap<string, Fields>): Resolve {
  return (path, use) => {
    const split = path.lastIndexOf('.');
    const field = path.slice(split + 1);
    const fields = visible.get(path.slice(0, split));
    const sample = fields?.[field];
    if (!fields || !Object.hasOwn(fields, field) || sample === undefined) throw new Error('unknown_field');
    if (use === 'condition' && !safe.has(field)) throw new Error('untrusted_condition');
    if (use === 'resource' && field !== 'name') throw new Error('invalid_resource');
    return sample;
  };
}
