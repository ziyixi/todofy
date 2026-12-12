import { Validator, escapePointer, schemaArrayKeyword, schemaKeyword, schemaMapKeyword } from '@cfworker/json-schema';
import type { GenerateRequest } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { invalid } from './errors.ts';
import { routeFor } from './catalog.ts';
const encoder = new TextEncoder();
export const MAX_INPUT_BYTES = 2 * 1024 * 1024;

interface CompiledSchema {
  readonly isArray: boolean;
  readonly providerSchema: string;
  readonly validator: Validator;
  readonly badPattern: string | undefined;
  /** Built on first failure: reports every violation instead of stopping at the first. */
  detail?: Validator;
}
const compiledSchemas = new Map<string, CompiledSchema>();
const MAX_COMPILED_SCHEMAS = 16;

function compiledSchema(schemaJson: string): CompiledSchema {
  const cached = compiledSchemas.get(schemaJson);
  if (cached) return cached;
  const schema = JSON.parse(schemaJson) as ConstructorParameters<typeof Validator>[0] & { type?: string };
  const isArray = schema.type === 'array';
  const entry: CompiledSchema = {
    isArray,
    providerSchema: isArray
      ? JSON.stringify({
          type: 'object',
          properties: { result: schema },
          required: ['result'],
          additionalProperties: false,
        })
      : schemaJson,
    validator: new Validator(schema),
    badPattern: uncompiledPattern(schema),
  };
  if (compiledSchemas.size >= MAX_COMPILED_SCHEMAS) {
    const oldest = compiledSchemas.keys().next().value;
    if (oldest !== undefined) compiledSchemas.delete(oldest);
  }
  compiledSchemas.set(schemaJson, entry);
  return entry;
}

/** Providers require an object root; Todofy's existing recommendation contract is an array. */
export function providerOutputSchema(schemaJson: string): string {
  return schemaJson ? compiledSchema(schemaJson).providerSchema : schemaJson;
}

/** Keep the provider's envelope private and validate the caller's original format afterward. */
export function callerOutput(schemaJson: string, output: string): string {
  if (!schemaJson || !compiledSchema(schemaJson).isArray) return output;
  try {
    const value = JSON.parse(output) as Record<string, unknown> | null;
    return value && typeof value === 'object' && !Array.isArray(value) && 'result' in value
      ? JSON.stringify(value.result)
      : output;
  } catch {
    return output;
  }
}
function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern, 'u');
    return true;
  } catch {
    return false;
  }
}
/** Queues a keyword map's subschemas, or returns the pointer of a `patternProperties` key that does not compile. */
function queueMapEntries(keyword: string, value: object, at: string, pending: [unknown, string][]): string | undefined {
  for (const [name, child] of Object.entries(value)) {
    if (keyword === 'patternProperties' && !compiles(name)) return `${at}/${escapePointer(name)}`;
    pending.push([child, `${at}/${escapePointer(name)}`]);
  }
  return undefined;
}

/**
 * The validator compiles `pattern` values and `patternProperties` keys with the `u` flag only while checking an
 * answer. Visit each subschema under the validator's own keyword tables once (breadth-first, without recursion)
 * and return the JSON pointer of the first pattern that does not compile. The tables are plain objects, so only
 * their own keys count; an unknown keyword such as `constructor` is not a subschema position.
 */
function uncompiledPattern(root: unknown): string | undefined {
  const pending: [unknown, string][] = [[root, '']];
  for (const [node, pointer] of pending) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const schema = node as Record<string, unknown>;
    if (typeof schema.pattern === 'string' && !compiles(schema.pattern)) return `${pointer}/pattern`;
    for (const [keyword, value] of Object.entries(schema)) {
      const at = `${pointer}/${escapePointer(keyword)}`;
      if (Array.isArray(value)) {
        if (Object.hasOwn(schemaArrayKeyword, keyword))
          value.forEach((item, index) => pending.push([item, `${at}/${index}`]));
      } else if (Object.hasOwn(schemaMapKeyword, keyword) && value && typeof value === 'object') {
        const bad = queueMapEntries(keyword, value, at, pending);
        if (bad !== undefined) return bad;
      } else if (Object.hasOwn(schemaKeyword, keyword)) pending.push([value, at]);
    }
  }
  return undefined;
}
export function validateConfig(config: GenerateRequest): void {
  let route;
  try {
    route = routeFor(config.model);
  } catch {
    invalid('MODEL_NOT_FOUND', 'Choose a configured model.');
  }
  if (route.provider === 'workers_ai') invalid('MODEL_CAPABILITY_UNSUPPORTED', 'This model does not generate text.');
  if (config.effort && !route.efforts.includes(config.effort))
    invalid('PARAMETER_UNSUPPORTED', 'This model does not support the requested effort.');
  // Haiku runs without thinking at effort high or below, which are all the efforts its route offers.
  if (config.thinkingOff && !route.upstreamModel.startsWith('claude-haiku'))
    invalid('PARAMETER_UNSUPPORTED', 'Only a Claude Haiku model can run without thinking.');
  if (config.maxOutputTokens && route.provider === 'codex')
    invalid('PARAMETER_UNSUPPORTED', 'Codex does not support an output token cap.');
  if (
    config.maxOutputTokens &&
    (!Number.isInteger(config.maxOutputTokens) || config.maxOutputTokens < 1 || config.maxOutputTokens > 64000)
  )
    invalid('INVALID_PARAMETER', 'Output token cap must be between 1 and 64000.');
  if (config.outputSchemaJson) {
    if (encoder.encode(config.outputSchemaJson).length > 128 * 1024)
      invalid('SCHEMA_TOO_LARGE', 'Output schema exceeds 128 KiB.');
    let compiled: CompiledSchema;
    try {
      compiled = compiledSchema(config.outputSchemaJson);
    } catch {
      invalid('INVALID_SCHEMA', 'Use a valid standard JSON Schema.');
    }
    if (compiled.badPattern !== undefined)
      invalid(
        'INVALID_SCHEMA',
        `Output schema pattern at ${compiled.badPattern} is not a valid Unicode (u flag) regular expression.`,
      );
  }
}
const MAX_REPORTED_PROBLEMS = 5;

/**
 * Why an answer misses the caller's format, or null when it fits. The text names schema locations and limits only,
 * never answer content, so it is safe to log and to show the model in a correction turn.
 */
export function outputProblem(config: GenerateRequest, output: string): string | null {
  if (encoder.encode(output).length > 2 * 1024 * 1024) return 'The answer is larger than 2 MiB.';
  if (!config.outputSchemaJson) return output.trim() ? null : 'The answer is empty.';
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return 'The answer is not a single valid JSON value.';
  }
  const compiled = compiledSchema(config.outputSchemaJson);
  if (compiled.validator.validate(value).valid) return null;
  compiled.detail ??= new Validator(
    JSON.parse(config.outputSchemaJson) as ConstructorParameters<typeof Validator>[0],
    '2019-09',
    false,
  );
  const errors = compiled.detail.validate(value).errors;
  // Keep the innermost violations: a parent "does not match schema" entry only repeats its children, and a
  // `false` subschema's own entry only repeats the keyword (such as additionalProperties) that points to it.
  const leaves = errors.filter(
    (error) =>
      error.keyword !== 'false' &&
      !errors.some((other) => other !== error && other.keywordLocation.startsWith(`${error.keywordLocation}/`)),
  );
  const shown = leaves
    .slice(0, MAX_REPORTED_PROBLEMS)
    .map((error) => `${error.instanceLocation.replace(/^#/, '') || '/'}: ${error.error}`);
  const more = leaves.length > shown.length ? ` (+${leaves.length - shown.length} more)` : '';
  return shown.length ? `${shown.join(' ')}${more}` : 'The answer does not match the output schema.';
}
export function budget(value: number): number {
  const result = value || 110000;
  if (!Number.isInteger(result) || result < 1000 || result > 840000)
    invalid('INVALID_DEADLINE', 'Timeout must be between 1000 and 840000 ms.');
  return result;
}

/** A batch context's longest lifetime: six hours, well inside the provider's own 24-hour batch expiry. */
export const BATCH_LIFETIME_MS = 21_600_000;

/** A context's lifetime: up to 840000 ms (zero selects that), or up to BATCH_LIFETIME_MS for a batch context. */
export function lifetime(value: number, batch: boolean): number {
  if (!batch) return budget(value || 840000);
  const result = value || BATCH_LIFETIME_MS;
  if (!Number.isInteger(result) || result < 1000 || result > BATCH_LIFETIME_MS)
    invalid('INVALID_DEADLINE', `A batch context's lifetime must be between 1000 and ${String(BATCH_LIFETIME_MS)} ms.`);
  return result;
}
