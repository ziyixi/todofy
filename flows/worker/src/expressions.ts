/** Values can be read from the listed fields, never executed or traversed as JavaScript. */
export type Value = string | number | boolean | readonly string[];
export type Fields = Record<string, Value>;
export type Scope = {
  inputs: Fields;
  item: Fields;
  run: Fields;
  steps: Record<string, Fields>;
  answer?: Fields;
};
export type Resolve = (path: string, use: 'value' | 'condition' | 'resource') => Value;

export function lookup(context: Scope): Resolve {
  return (path) => {
    const [source, field = '', output = ''] = path.split('.');
    const row =
      source === 'steps'
        ? context.steps[field]
        : source === 'item'
          ? context.item
          : source === 'inputs'
            ? context.inputs
            : source === 'answer'
              ? context.answer
              : context.run;
    const key = source === 'steps' ? output : field;
    return row && Object.hasOwn(row, key) ? (row[key] ?? '') : '';
  };
}

export function destination(resource: string, app: string): string {
  if (app === 'books' && /^books\/[\w-]+$/u.test(resource)) {
    return 'https://books.ziyixi.science/#book/' + resource.slice(6);
  }
  if (app === 'watch' && /^watches\/[\w-]+(?:\/changes\/[\w-]+)?$/u.test(resource)) {
    return 'https://watch.ziyixi.science/' + resource.split('/').slice(0, 2).join('/');
  }
  throw new Error('invalid_resource');
}

const PATH = /^(?:(?:item|answer|inputs|run)|steps\.[a-z][a-z0-9_]*)\.[a-z][a-z0-9_]*$/u;

function value(term: string, read: Resolve): Value {
  const [path = '', pipe, ...rest] = term.trim().split(/\s*\|\s*/u);
  if (rest.length || !PATH.test(path)) throw new Error('bad_expression');
  if (pipe === undefined) return read(path, 'value');
  const resource = read(path, 'resource');
  if (typeof resource !== 'string') throw new Error('invalid_resource');
  if (pipe === 'parent' && /^watches\/[\w-]+\/changes\/[\w-]+$/u.test(resource))
    return resource.split('/').slice(0, 2).join('/');
  if (pipe === 'link watch' || pipe === 'link books') return destination(resource, pipe.slice(5));
  throw new Error('bad_pipe');
}

export function asText(input: Value): string {
  return typeof input === 'object' ? input.join('\n') : String(input);
}

/** A single substitution preserves the type, including a list of passages. */
export function render(source: string, read: Resolve): Value {
  const parts = source.split(/\$\{([^{}]+)\}/u);
  if (parts.length === 3 && !parts[0] && !parts[2]) return value(parts[1] ?? '', read);
  return parts
    .map((part, index) => {
      if (index % 2) return asText(value(part, read));
      if (part.includes('${')) throw new Error('bad_expression');
      return part;
    })
    .join('');
}

function operand(input: string, read: Resolve): Value {
  if (PATH.test(input)) return read(input, 'condition');
  if (/^"[a-z0-9_-]*"$/u.test(input)) return input.slice(1, -1);
  if (input === 'true' || input === 'false') return input === 'true';
  if (/^-?\d+(?:\.\d+)?$/u.test(input)) return Number(input);
  throw new Error('bad_condition');
}

function compare(test: string, read: Resolve): boolean {
  const match = /^([^\s!=<>]+)\s*(==|!=|<|>)\s*([^\s!=<>]+)$/u.exec(test.trim());
  if (!match) throw new Error('bad_condition');
  const left = operand(match[1] ?? '', read);
  const right = operand(match[3] ?? '', read);
  if (match[2] === '==') return left === right;
  if (match[2] === '!=') return left !== right;
  if (typeof left !== 'number' || typeof right !== 'number') throw new Error('numeric_condition_required');
  return match[2] === '<' ? left < right : left > right;
}

/** Parse every clause even when an earlier one decides the result, so validation sees every reference. */
export function matches(source: string, read: Resolve): boolean {
  if (!source.startsWith('${') || !source.endsWith('}')) throw new Error('bad_condition');
  const alternatives = source
    .slice(2, -1)
    .split('||')
    .map((group) =>
      group
        .split('&&')
        .map((term) => compare(term, read))
        .every(Boolean),
    );
  return alternatives.some(Boolean);
}
