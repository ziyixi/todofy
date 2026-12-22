#!/usr/bin/env node
/**
 * Compiles an AI feature's declaration (a Dotprompt file, https://google.github.io/dotprompt) into plain data that
 * packages/ai-kit renders without a template engine: Workers may not build functions from text, and TypeScript and
 * Python must send the same bytes. Dotprompt's own parser and Picoschema reader do the reading; only the parts of the
 * template language that both renderers implement are accepted, and anything else fails with its line.
 *
 *   node tools/ai/compile.mjs <feature>.prompt [--ts <file>] [--json <file>] [--needs <file>]
 *   (no option: the JSON on stdout)
 *
 * A partial `{{>name}}` is the file `_name.prompt` beside the declaration, taken verbatim: the text an application may
 * replace at run time (the owner's saved prompt).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { Dotprompt } from 'dotprompt';
import Handlebars from 'handlebars';

const FEATURE_NAME = /^(?=.{3,64}$)[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const ROLES = ['system', 'user'];
/** The types each use of a variable accepts. `if` takes only types whose emptiness means the same in both languages. */
const USES = { text: ['string', 'integer'], if: ['boolean', 'string', 'array'] };

/**
 * How much longer than the model the caller waits. The Router ends the model at the request's own timeout and says so
 * (MODEL_TIMEOUT, which counts against the item); a caller that gave up first would take it for an outage.
 */
const ANSWER_GRACE_MS = 10_000;

class DeclarationError extends Error {}

function fail(message, node) {
  throw new DeclarationError(node?.loc ? `line ${node.loc.start.line} of the prompt: ${message}` : message);
}

/** The variable a mustache or `if` names, checked against the declared input. */
function variable(path, use, input) {
  const name = path?.type === 'PathExpression' && path.parts.length === 1 && path.depth === 0 ? path.parts[0] : '';
  const declared = Object.hasOwn(input, name) ? input[name] : fail(`{{${path?.original}}} is not an input`, path);
  if (use !== 'json' && !USES[use].includes(declared.type))
    fail(`{{${name}}} is ${declared.type ?? 'any'}: ${use} takes ${USES[use].join(', ')}`, path);
  return name;
}

function mustache(node, input) {
  const { path, params, hash } = node;
  if (path.original === 'role') {
    const role = params[0]?.value;
    if (!ROLES.includes(role)) fail(`role takes ${ROLES.join(' or ')}`, node);
    const cache = hash?.pairs.some((pair) => pair.key === 'cache' && pair.value.value === true);
    return { role, ...(cache ? { cache: true } : {}) };
  }
  if (path.original === 'json' && params.length === 1 && !hash) return { json: variable(params[0], 'json', input) };
  if (params.length || hash)
    fail(`{{${path.original}}} takes no arguments here: only role, json, #if and variables`, node);
  return { var: variable(path, 'text', input) };
}

/** The template as a flat list of parts, each with the flags it depends on. */
function lower(program, input, partials, when = []) {
  return program.body.flatMap((node) => {
    const own = (part) => ({ ...part, ...(when.length ? { if: when } : {}) });
    switch (node.type) {
      case 'ContentStatement':
        return node.value === '' ? [] : [own({ text: node.value })];
      case 'CommentStatement':
        return [];
      case 'MustacheStatement':
        return [own(mustache(node, input))];
      case 'PartialStatement':
        if (!Object.hasOwn(partials, node.name.original)) partials[node.name.original] = null;
        return [own({ partial: node.name.original })];
      case 'BlockStatement':
        if (node.path.original !== 'if' || node.inverse || node.params.length !== 1)
          fail(`only {{#if input}} without else: build {{#${node.path.original}}} in the application`, node);
        return lower(node.program, input, partials, [...when, variable(node.params[0], 'if', input)]);
      default:
        return fail(`${node.type} is not supported`, node);
    }
  });
}

/** Drops the blank text around each message: the line breaks the declaration has only to be readable. */
function trimMessages(parts) {
  const messages = [];
  for (const part of parts) {
    if ('role' in part) messages.push([part]);
    else if (messages.length) messages.at(-1).push(part);
    else if (part.text?.trim() !== '') fail('the prompt starts with {{role "system"}} or {{role "user"}}');
  }
  return messages.flatMap(([role, ...body]) => {
    if (body[0]?.text !== undefined) body[0] = { ...body[0], text: body[0].text.trimStart() };
    const last = body.length - 1;
    if (body[last]?.text !== undefined) body[last] = { ...body[last], text: body[last].text.trimEnd() };
    return [role, ...body.filter((part) => part.text !== '')];
  });
}

/**
 * A schema both ai-kits can check: Picoschema's keywords, no others. Providers' strict modes need every property typed,
 * and Picoschema leaves an enumeration's type out.
 */
function checked({ type, enum: values, properties, items, maxItems, additionalProperties: rest, ...others }) {
  const unknown = Object.keys(others).find((key) => key !== 'description' && key !== 'required');
  if (unknown !== undefined) fail(`the schema keyword ${unknown} is not supported: check it in the application`);
  const text = type === undefined && values?.every((value) => typeof value === 'string');
  if (maxItems !== undefined && typeof maxItems !== 'string' && !(Number.isInteger(maxItems) && maxItems > 0))
    fail('maxItems is a positive whole number, or the integer input that gives it');
  const each = (entries) => Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, checked(value)]));
  return {
    ...(type === undefined && !text ? {} : { type: type ?? 'string' }),
    ...(maxItems === undefined ? {} : { maxItems }),
    ...(properties === undefined ? {} : { properties: each(properties) }),
    ...(items === undefined ? {} : { items: checked(items) }),
    ...(values === undefined ? {} : { enum: values }),
    ...others,
    ...(rest === undefined ? {} : { additionalProperties: typeof rest === 'object' ? checked(rest) : rest }),
  };
}

/** The answer's schema: a plain string for ordinary text. */
function answer({ format, schema }) {
  if (format === 'text' && schema === undefined) return { type: 'string' };
  if (format !== 'json' || !['object', 'array'].includes(schema?.type))
    fail('output is {format: json} with the schema of an object or an array, or {format: text} without one');
  return checked(schema);
}

function settings(meta) {
  const { name, model, config = {}, ext } = meta;
  const { caller, attempts, exam } = ext.ai ?? {};
  if (!FEATURE_NAME.test(name ?? '')) fail('name is <app>.<feature>, in lower case and at most 64 characters');
  if (typeof model !== 'string' || typeof caller !== 'string') fail('model and ai.caller are required');
  if (config.effort !== undefined && !EFFORTS.includes(config.effort))
    fail(`config.effort is one of ${EFFORTS.join(', ')}, or left out for the model's own`);
  const tries = typeof attempts === 'number' ? { content: attempts, timeout: attempts } : attempts;
  for (const [key, value] of Object.entries({ timeoutMs: config.timeoutMs, ...tries }))
    if (!Number.isInteger(value) || value < 1) fail(`${key} is a positive whole number`);
  if (tries?.content === undefined || tries.timeout === undefined)
    fail('ai.attempts says how often a bad answer (content) and a timeout are tried before the item is given up');
  return {
    name,
    caller,
    model,
    effort: config.effort ?? '',
    timeoutMs: config.timeoutMs,
    maxOutputTokens: config.maxOutputTokens ?? 0,
    attempts: { content: tries.content, timeout: tries.timeout },
    exam: exam ?? name,
  };
}

/** What a scorecard is for: the exact prompt and output format. ai_kit.digest (Python) computes the same. */
export function digest({ parts, partials, output }) {
  return createHash('sha256')
    .update(JSON.stringify([parts, partials, output]))
    .digest('hex');
}

/** @param {string} source the declaration @param {(name: string) => string} partial reads a partial's text */
export async function compile(source, partial) {
  const dotprompt = new Dotprompt();
  const parsed = dotprompt.parse(source);
  // Dotprompt prints a YAML error and goes on without the front matter.
  if (parsed.raw === undefined) fail('the front matter is not valid YAML');
  const meta = await dotprompt.renderMetadata(parsed);
  const own = settings({ ...meta, ext: parsed.ext });
  const input = checked(meta.input?.schema ?? { type: 'object', properties: {}, required: [] });
  const output = answer(meta.output ?? {});
  const limits = [...JSON.stringify(output).matchAll(/"maxItems":"([^"]*)"/g)].map(([, name]) => name);
  for (const name of limits)
    if (input.properties[name]?.type !== 'integer') fail(`maxItems ${name} is not an integer input`);
  const partials = {};
  const parts = trimMessages(lower(Handlebars.parse(parsed.template), input.properties, partials));
  const roles = parts.flatMap((part) => ('role' in part ? [part.role] : []));
  if (roles.filter((role) => role === 'user').length !== 1 || roles.at(-1) !== 'user')
    fail('one {{role "user"}} message, the last');
  const used = new Set([...limits, ...parts.flatMap((part) => [part.var, part.json, ...(part.if ?? [])])]);
  for (const name of Object.keys(input.properties)) if (!used.has(name)) fail(`input ${name} is never used`);
  for (const name of Object.keys(partials)) {
    partials[name] = partial(name);
    if (partials[name].includes('{{')) fail(`partial ${name} is plain text: no {{`);
  }
  const feature = { ...own, input, parts, partials, output };
  return { ...feature, digest: digest(feature) };
}

/** The TypeScript module: the same data, with literal types for ai-kit's checks. */
export function typescript(feature) {
  const name = feature.name.split('.')[1].replaceAll(/-(.)/g, (_, letter) => letter.toUpperCase());
  return `// Compiled from ${feature.name}'s .prompt file by tools/ai/compile.mjs. Never edited or committed.\nexport const ${name} = ${JSON.stringify(feature, null, 2)} as const;\n`;
}

/** What the feature asks of the service it runs in, for the service framework to hold against its app.toml. */
export function needs(feature) {
  const waits = feature.timeoutMs + ANSWER_GRACE_MS;
  const service = 'modelrouter.inference.v1.ModelService';
  // One attempt: the item's own attempts are the application's to count, and a repeated call is paid twice.
  const router = { app: 'model-router', service, attempt_ms: waits, deadline_ms: waits, attempts: 1 };
  return { plugin: 'ai', dependencies: [router] };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { ts: { type: 'string' }, json: { type: 'string' }, needs: { type: 'string' } },
  });
  const [file] = positionals;
  if (file === undefined)
    throw new DeclarationError('usage: compile.mjs <feature>.prompt [--ts <file>] [--json <file>] [--needs <file>]');
  const partial = (name) => readFileSync(join(dirname(file), `_${name}.prompt`), 'utf8');
  const feature = await compile(readFileSync(file, 'utf8'), partial);
  const json = `${JSON.stringify(feature, null, 2)}\n`;
  if (values.ts !== undefined) writeFileSync(values.ts, typescript(feature));
  if (values.json !== undefined) writeFileSync(values.json, json);
  if (values.needs !== undefined) writeFileSync(values.needs, `${JSON.stringify(needs(feature), null, 2)}\n`);
  if (Object.keys(values).length === 0) process.stdout.write(json);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    if (!(error instanceof DeclarationError)) throw error;
    process.stderr.write(`${process.argv[2] ?? 'compile'}: ${error.message}\n`);
    process.exitCode = 1;
  }
}
