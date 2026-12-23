/**
 * What a program can call of an app, as an OpenAPI 3.1 document: for its author, for a client generator, for a coding
 * agent. Written from the catalog when it is asked for, so it cannot say anything else than the protos do. The addresses
 * and the messages are the page's; `Idempotency-Key` is this app's (../../docs/design.md "One call").
 */
import type { App, Method } from '@ziyixi/proto/api/catalog/v1/catalog_pb';
import { Effect, EffectSchema } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { parseTemplate, type PathTemplate } from '@ziyixi/proto/http-path';
import { wireEnum } from '@ziyixi/proto/wire-json';
import { PART_SHA256_HEADER } from '@ziyixi/worker-kit/file-parts';
import { nameOf, type Found } from './catalog.ts';
import { summaryOf } from './directory.ts';

type Json = Readonly<Record<string, unknown>>;
interface Schema extends Json {
  readonly $ref?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
}
type Schemas = Readonly<Record<string, Schema>>;

const REFERENCE = /"#\/\$defs\/([^"]+)"/g;
const named = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const nameIn = (reference: string): string => reference.slice(reference.lastIndexOf('/') + 1);

const parsed = new Map<string, Schemas>();
/** The schemas of an app's messages; read once, when the first caller wants to know. */
export function schemasOf({ app, schemas }: App): Schemas {
  const known = parsed.get(app) ?? (JSON.parse(schemas.replace(REFERENCE, '"#/components/schemas/$1"')) as Schemas);
  parsed.set(app, known);
  return known;
}

const EFFECTS = wireEnum(EffectSchema, Effect);
export const effectName = (effect: Effect): string | null => EFFECTS.name(effect);

/**
 * A template's path, with a parameter for each `*`: a field that is one segment by its own name (`{book}`), one in the
 * middle of a name after the literal before it (`{name=watches/*}` is `watches/{watches_id}`).
 */
export function pathOf(template: PathTemplate): { readonly path: string; readonly parameters: string[] } {
  const { segments, variables, verb } = template;
  const parameters: string[] = [];
  const parts = segments.map((segment, i) => {
    if (segment.kind === 'literal') return segment.value;
    const before = segments[i - 1];
    const alone = variables.find(({ start, end }) => start === i && end === i + 1);
    const name =
      alone?.fieldPath.join('_') ?? `${before?.kind === 'literal' ? before.value.replace(/\W/g, '_') : 'path'}_id`;
    parameters.push(name);
    return `{${name}}`;
  });
  return { path: `/${parts.join('/')}${verb === undefined ? '' : `:${verb}`}`, parameters };
}

/** A message without the fields that travel in the address. */
function without({ properties = {}, required = [], ...rest }: Schema, taken: ReadonlySet<string>): Schema {
  const left = Object.entries(properties).filter(([name]) => !taken.has(name));
  return { ...rest, properties: Object.fromEntries(left), required: required.filter((name) => !taken.has(name)) };
}

/** The fields of a message as query parameters: those of a message in it as `a.b`. */
function queryOf(schemas: Schemas, message: Schema, prefix = '', depth = 0): Json[] {
  return Object.entries(message.properties ?? {}).flatMap(([name, field]): Json[] => {
    const nested = field.$ref === undefined ? undefined : schemas[nameIn(field.$ref)];
    if (nested !== undefined && depth < 3) return queryOf(schemas, nested, `${prefix}${name}.`, depth + 1);
    const { description, readOnly, ...schema } = field;
    if (readOnly === true) return [];
    const needed = prefix === '' && message.required?.includes(name) === true;
    return [{ name: prefix + name, in: 'query', required: needed, description, schema }];
  });
}

const NUMBER_PARAMETER: Json = {
  name: 'Idempotency-Key',
  in: 'header',
  required: true,
  description:
    "The program's own number of the change: new for each one, the same when a call is repeated, which then gets the first call's answer and changes nothing twice.",
  schema: { type: 'string', minLength: 8, maxLength: 128 },
};

const SHA256_PARAMETER: Json = {
  name: PART_SHA256_HEADER,
  in: 'header',
  required: true,
  description: 'The SHA-256 of the body, in lower-case hexadecimal digits.',
  schema: { type: 'string', pattern: '^[0-9a-f]{64}$' },
};

/** What a call of a method sends: the parameters in its address and headers, and its body. */
export function inputOf(schemas: Schemas, method: Method): { readonly parameters: Json[]; readonly body?: Schema } {
  const template = parseTemplate(method.path);
  const request = schemas[method.request] ?? {};
  const elsewhere = new Set(template.variables.map(({ fieldPath }) => fieldPath[0] ?? ''));
  // The call's number stands for it (call.ts).
  if (method.takesRequestId) elsewhere.add('request_id');
  const whole = method.body === '*';
  const rest = without(request, whole ? elsewhere : new Set([...elsewhere, method.body]));
  const path = pathOf(template).parameters.map((name): Json => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
  const parameters = [
    ...path,
    ...(whole ? [] : queryOf(schemas, rest)),
    ...(method.effect === Effect.READ ? [] : [NUMBER_PARAMETER]),
    ...(method.takesFile ? [SHA256_PARAMETER] : []),
  ];
  if (method.body === '' || method.takesFile) return { parameters };
  return { parameters, body: whole ? rest : (request.properties?.[method.body] ?? {}) };
}

const json = (schema: Schema): Json => ({ 'application/json': { schema } });
/** Bytes as they are, which have no schema. */
const FILE: Json = { 'application/octet-stream': {} };

function operationOf(schemas: Schemas, found: Found): Json {
  const { method } = found;
  const { parameters, body } = inputOf(schemas, method);
  const sent = method.takesFile ? FILE : body === undefined ? undefined : json(body);
  const answer = method.response === '' ? { type: 'object' } : named(method.response);
  return {
    operationId: method.method.split('.').slice(-2).join('.'),
    summary: summaryOf(method.description),
    description: method.description,
    'x-method': nameOf(found),
    'x-effect': effectName(method.effect),
    parameters,
    ...(sent === undefined ? {} : { requestBody: { required: true, content: sent } }),
    responses: {
      '200': method.answersFile
        ? { description: 'The file, under its own content type.', content: { '*/*': {} } }
        : { description: 'The answer.', content: json(answer) },
      default: { description: 'A google.rpc.Status; branch on ErrorInfo.reason.', content: json({ type: 'object' }) },
    },
  };
}

/** The schemas an object refers to, with those they refer to. */
function used(schemas: Schemas, from: unknown): Schemas {
  const found: Record<string, Schema> = {};
  const visit = (value: unknown): void => {
    for (const [, name = ''] of JSON.stringify(value).matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
      const schema = schemas[name];
      if (schema === undefined || name in found) continue;
      found[name] = schema;
      visit(schema);
    }
  };
  visit(from);
  return found;
}

/** One message as a JSON Schema that stands alone, without the fields the caller does not fill in. */
export function messageSchema(app: App, message: string, leftOut: readonly string[] = []): Json {
  const schemas = schemasOf(app);
  const schema = without(schemas[message] ?? {}, new Set(leftOut));
  const alone = JSON.stringify({ ...schema, $defs: used(schemas, schema) });
  return JSON.parse(alone.replaceAll('#/components/schemas/', '#/$defs/')) as Json;
}

/** The document of an app's `methods`, called at `origin`. */
export function openApi(app: App, methods: readonly Method[], origin: string): Json {
  const schemas = schemasOf(app);
  const paths: Record<string, Record<string, Json>> = {};
  for (const method of methods) {
    const { path } = pathOf(parseTemplate(method.path));
    (paths[path] ??= {})[method.verb.toLowerCase()] = operationOf(schemas, { app, method });
  }
  return {
    openapi: '3.1.0',
    info: { title: app.title, version: '1' },
    servers: [{ url: `${origin}/call/${app.app}` }],
    security: [{ key: [] }],
    paths,
    components: { securitySchemes: { key: { type: 'http', scheme: 'bearer' } }, schemas: used(schemas, paths) },
  };
}
