/**
 * The tools as an assistant lists them. Every conversation that has them pays for this text, so an argument's schema says
 * here only what helps to fill it in: a call is still checked against the whole one. Left out are
 *
 * - what a caller needs no telling: which schema language this is, that no other argument exists, that a text it gives is
 *   not empty, that an integer is one;
 * - a default that says no more than leaving the argument out, and that an argument also takes an empty value: where that
 *   does something of its own, such as to clear a date, the argument's description says so;
 * - a pattern that a format says shorter, and one that any id passes, as ids are copied from an answer. One for a
 *   lower-case code or a path stays: the caller makes those up.
 */
import type { McpServer, Tool } from '@modelcontextprotocol/server';

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A text of each format, for telling which of them a pattern spells. */
const FORMATS = { uuid: '3b241101-e2bb-4255-8caf-4136c566a962', date: '2026-12-24' } as const;
const ID = 'A1';
const CODE = 'a-1';
const PATH = 'a/1';
const SENTENCE = 'A b.';

function trimPattern(node: Node): void {
  const { pattern, format } = node;
  if (typeof pattern !== 'string') return;
  const takes = new RegExp(pattern);
  const spelled = (['uuid', 'date'] as const).find((name) => takes.test(FORMATS[name]) && !takes.test(CODE));
  if (format === undefined && spelled !== undefined) node['format'] = spelled;
  const anyId = takes.test(ID) && (takes.test(SENTENCE) || !takes.test(PATH));
  if (node['format'] !== undefined || anyId) delete node['pattern'];
}

/** `anyOf` of one thing and an empty value: the thing. */
function trimEmpty(node: Node): void {
  const choices = node['anyOf'];
  if (!Array.isArray(choices)) return;
  const [only, ...others] = choices.filter(
    (choice): choice is Node => isNode(choice) && choice['const'] !== '' && choice['type'] !== 'null',
  );
  if (only === undefined || others.length > 0) return;
  delete node['anyOf'];
  Object.assign(node, only);
}

function trim(value: unknown): void {
  if (Array.isArray(value)) value.forEach(trim);
  if (!isNode(value)) return;
  trimEmpty(value);
  trimPattern(value);
  if (['""', 'false', '0', '[]', '{}'].includes(JSON.stringify(value['default']))) delete value['default'];
  delete value['$schema'];
  if (value['additionalProperties'] === false) delete value['additionalProperties'];
  if (value['minLength'] === 1) delete value['minLength'];
  if (value['maximum'] === Number.MAX_SAFE_INTEGER) delete value['maximum'];
  if (value['minimum'] === Number.MIN_SAFE_INTEGER) delete value['minimum'];
  for (const [key, child] of Object.entries(value)) {
    // An argument may be called `default` or `pattern`: below `properties` the keys are names.
    if (key === 'properties' && isNode(child)) Object.values(child).forEach(trim);
    else trim(child);
  }
}

/** The arguments of a tool as they are listed; the schema it was given stays as it is. */
export function listed(schema: Tool['inputSchema']): Tool['inputSchema'] {
  const copy = structuredClone(schema);
  trim(copy);
  return copy;
}

/** Makes `server` list its tools this way. */
export function listShort(server: McpServer): void {
  server.server.use('tools/list', async (request, ctx, next) => {
    const result = await next(request, ctx);
    const tools = (result['tools'] as Tool[]).map((tool) => ({ ...tool, inputSchema: listed(tool.inputSchema) }));
    return { ...result, tools };
  });
}
