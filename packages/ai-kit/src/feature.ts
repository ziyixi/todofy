/** An AI feature as compiled data (tools/ai/compile.mjs), its types, and its prompt with the inputs filled in. */

/** The part of JSON Schema a declaration can hold; the compiler refuses the rest. */
export interface Schema {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly items?: Schema;
  /** A number, or the input that gives it. */
  readonly maxItems?: number | string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | Schema;
}

/** A piece of the prompt, in order; `role` starts a message, `if` names the inputs it needs. */
interface Part {
  readonly role?: 'system' | 'user';
  readonly cache?: boolean;
  readonly text?: string;
  readonly var?: string;
  readonly json?: string;
  readonly partial?: string;
  readonly if?: readonly string[];
}

export interface Feature {
  readonly name: string;
  readonly caller: string;
  readonly model: string;
  /** Empty: the model's own. */
  readonly effort: string;
  readonly timeoutMs: number;
  /** 0: the Router's default. */
  readonly maxOutputTokens: number;
  /** How often one item is tried before it is given up, by the kind of failure. */
  readonly attempts: { readonly content: number; readonly timeout: number };
  readonly exam: string;
  readonly input: Schema;
  readonly parts: readonly Part[];
  /** The texts an application may replace at run time, with their defaults. */
  readonly partials: Readonly<Record<string, string>>;
  /** A plain string is an answer in ordinary text; anything else is JSON of this shape. */
  readonly output: Schema;
  readonly digest: string;
}

type Scalars = { string: string; integer: number; number: number; boolean: boolean; null: null };
/** The TypeScript type a schema describes. */
export type FromSchema<S> = S extends { readonly enum: readonly (infer Value)[] }
  ? Value
  : S extends { readonly type: 'array'; readonly items: infer Item }
    ? readonly FromSchema<Item>[]
    : S extends { readonly type: 'object'; readonly properties: infer Properties }
      ? { readonly [Key in keyof Properties]: FromSchema<Properties[Key]> }
      : S extends { readonly type: keyof Scalars }
        ? Scalars[S['type']]
        : S extends { readonly type: readonly [infer One, 'null'] }
          ? FromSchema<Omit<S, 'type'> & { readonly type: One }> | null | undefined
          : unknown;
export type VarsOf<F extends Feature> = FromSchema<F['input']>;
export type OutputOf<F extends Feature> = FromSchema<F['output']>;
export type Replacements<F extends Feature> = { readonly [Name in keyof F['partials']]?: string };

const present = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : Boolean(value));

function textOf(part: Part, vars: Readonly<Record<string, unknown>>, partials: Readonly<Record<string, string>>) {
  if (part.partial !== undefined) return partials[part.partial] ?? '';
  if (part.json !== undefined) return JSON.stringify(vars[part.json]);
  return part.var === undefined ? (part.text ?? '') : String(vars[part.var]);
}

/** The system messages and the input, exactly as the model receives them; a message left blank is not sent. */
export function render<F extends Feature>(
  feature: F,
  vars: VarsOf<F>,
  replace: Replacements<F> = {},
): { readonly system: readonly { readonly text: string; readonly cache: boolean }[]; readonly input: string } {
  const values = vars as Readonly<Record<string, unknown>>;
  const partials = { ...feature.partials, ...replace } as Readonly<Record<string, string>>;
  const messages: { role: 'system' | 'user'; cache: boolean; text: string }[] = [];
  for (const part of feature.parts) {
    if (part.if?.some((name) => !present(values[name]))) continue;
    const current = messages.at(-1);
    if (part.role !== undefined) messages.push({ role: part.role, cache: part.cache ?? false, text: '' });
    else if (current !== undefined) current.text += textOf(part, values, partials);
  }
  return {
    system: messages.flatMap(({ role, text, cache }) => (role === 'system' && text.trim() ? [{ text, cache }] : [])),
    input: messages.at(-1)?.text ?? '',
  };
}

/** The output format with the limits its inputs give. */
export function outputSchema<F extends Feature>(feature: F, vars: VarsOf<F>): Schema {
  const values = vars as Readonly<Record<string, unknown>>;
  return JSON.parse(JSON.stringify(feature.output), (key, value: unknown) =>
    key === 'maxItems' && typeof value === 'string' ? values[value] : value,
  ) as Schema;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return Number.isInteger(value) ? 'integer' : typeof value;
}

/**
 * Whether an answer has the declared shape. The Router has already checked an ordinary answer with a full validator; it
 * does not check a batch's, and an application's types must not rest on another service's word.
 */
export function matches(schema: Schema, value: unknown): boolean {
  if (schema.enum !== undefined) return schema.enum.includes(value);
  const type = typeOf(value);
  const allowed = [schema.type ?? type].flat();
  if (!allowed.includes(type) && !(type === 'integer' && allowed.includes('number'))) return false;
  if (Array.isArray(value))
    return (
      value.length <= Number(schema.maxItems ?? Infinity) && value.every((item) => matches(schema.items ?? {}, item))
    );
  if (type !== 'object') return true;
  const { properties = {}, required = [], additionalProperties = true } = schema;
  const rest = typeof additionalProperties === 'boolean' ? {} : additionalProperties;
  return (
    required.every((name) => Object.hasOwn(value as object, name)) &&
    Object.entries(value as object).every(([name, entry]) =>
      Object.hasOwn(properties, name)
        ? matches(properties[name] ?? {}, entry)
        : additionalProperties !== false && matches(rest, entry),
    )
  );
}
