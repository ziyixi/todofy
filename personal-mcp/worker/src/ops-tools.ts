/**
 * What the two operations connections' tools share (ops-agent-tools.ts on `/ops`, ops-owner-tools.ts on `/ops-owner`;
 * docs/connection.md "Operations connections"). Each tool is one method of Home's OpsAgentApi (dashboard.ops.v1,
 * proto/dashboard/ops/v1/ops_agent.proto), called on the binding of its own connection, whose props alone name the role
 * (wrangler.toml). A tool names no role, app or other binding, and nothing here reaches an app: Home's guardrails decide
 * every call, and the app performs a run Home starts.
 *
 * - A tool's input is its method's request, bounded as the descriptors bound it (`wireInput`): a string by its format's
 *   pattern and length or by its allowed values, a number by its range, a list or a map by its count, and a field REQUIRED
 *   there is required here. A tool may add a note to a field, by its path, where the name and the bounds do not say what
 *   goes in. A field the descriptors leave unbounded, and a note of no field, are bugs that stop the module from loading.
 *   The request is read strictly once more before the call, as Home reads it.
 * - Home's answer is read with the method's answer schema and returned whole as data (source-tools.ts, source OPS): a
 *   refusal is `ok: false` with Home's code, not a tool error. A call Home does not answer, or answers outside its schema,
 *   is a tool error (OPS_UNAVAILABLE, or the code Home threw).
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import { formats } from '@ziyixi/proto/common/wire/v1/wire_pb';
import { OpsAgentService } from '@ziyixi/proto/dashboard/ops/v1/ops_agent_pb';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { field_behavior, FieldBehavior } from '@ziyixi/proto/google/api/field_behavior_pb';
import { getOption, ScalarType, type DescField, type DescMessage, type DescMethod } from '@ziyixi/proto/protobuf';
import { fieldRules, fromWire, toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { z } from 'zod';

/** A read: Home records at most the read itself (a brief's read time). */
export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** The repair run's write: a repeated ops_fix_list hands out what waits then, and Home refuses a repeated report. */
export const AGENT_WRITE = { ...READ, readOnlyHint: false, idempotentHint: false } as const;
/** The owner's write: a decision or a command Home carries out, which claude.ai can ask the owner to confirm each time. */
export const OWNER_WRITE = { ...READ, readOnlyHint: false, destructiveHint: true } as const;

/** A string field's schema: its format's pattern and length (`key` for a map's keys), or its allowed values. */
function text(field: DescField, rules: ReturnType<typeof fieldRules>, key: boolean): z.ZodType<string, string> {
  if (!key && rules.allowed.length > 0) return z.enum(rules.allowed as [string, ...string[]]);
  const name = key ? rules.keyFormat : rules.format;
  const format = getOption(field.parent.file, formats).find((candidate) => candidate.name === name);
  if (format === undefined) throw new Error(`${field.parent.typeName}.${field.name}: unbounded string`);
  const pattern = z.string().regex(new RegExp(`^(?:${format.pattern})$`, 'u'));
  return format.maxLength > 0 ? pattern.max(format.maxLength) : pattern;
}

/** A scalar value's schema (a list's item, a map's value): a string as `text` reads it, a number in its range, a bool. */
function scalar(field: DescField, type: ScalarType, rules: ReturnType<typeof fieldRules>): z.ZodType {
  if (type === ScalarType.STRING) return text(field, rules, false);
  if (type === ScalarType.BOOL) return z.boolean();
  if (type !== ScalarType.INT32 && type !== ScalarType.DOUBLE)
    throw new Error(`${field.parent.typeName}.${field.name}: scalar not in the profile`);
  let number = type === ScalarType.INT32 ? z.number().int().min(-0x80000000).max(0x7fffffff) : z.number();
  if (rules.minimum !== undefined) number = number.min(rules.minimum);
  if (rules.maximum !== undefined) number = number.max(rules.maximum);
  return number;
}

/** A list's or a map's count, which every list and map of a request must have. */
function count(field: DescField, rules: ReturnType<typeof fieldRules>): number {
  if (rules.maxItems <= 0) throw new Error(`${field.parent.typeName}.${field.name}: unbounded list`);
  return rules.maxItems;
}

/** What a request's fields are for, each by its path (`decision.yes`); `wireInput` takes out those it wrote. */
type Notes = Map<string, string>;

function value(field: DescField, notes: Notes, path: string): z.ZodType {
  const rules = fieldRules(field);
  switch (field.fieldKind) {
    case 'scalar':
      return scalar(field, field.scalar, rules);
    case 'message':
      return wireInput(field.message, notes, `${path}.`);
    case 'list': {
      if (field.listKind === 'enum')
        throw new Error(`${field.parent.typeName}.${field.name}: enums are not in the wire profile`);
      const item =
        field.listKind === 'message' ? wireInput(field.message, notes, `${path}.`) : scalar(field, field.scalar, rules);
      const list = z.array(item).max(count(field, rules));
      return rules.unique
        ? list.refine((items) => new Set(items).size === items.length, 'Each value at most once.')
        : list;
    }
    case 'map': {
      if (field.mapKey !== ScalarType.STRING || field.mapKind !== 'scalar')
        throw new Error(`${field.parent.typeName}.${field.name}: only maps of strings to scalars are read`);
      const max = count(field, rules);
      return z
        .record(text(field, rules, true), scalar(field, field.scalar, rules))
        .refine((entries) => Object.keys(entries).length <= max, `At most ${String(max)} entries.`);
    }
    case 'enum':
      throw new Error(`${field.parent.typeName}.${field.name}: enums are not in the wire profile`);
  }
}

/** `message` as a tool's input: exactly its wire fields, each bounded as its descriptor bounds it, with its note. */
function wireInput(message: DescMessage, notes: Notes, at = '') {
  const shape: Record<string, z.ZodType> = {};
  for (const field of message.fields) {
    const path = `${at}${field.name}`;
    const required = getOption(field, field_behavior).includes(FieldBehavior.REQUIRED);
    const bounded = required ? value(field, notes, path) : value(field, notes, path).optional();
    const note = notes.get(path);
    shape[field.name] = note === undefined ? bounded : bounded.describe(note);
    notes.delete(path);
  }
  return z.strictObject(shape);
}

/** The request of `method` as a tool's input, with what `notes` says of its fields. */
export function requestOf(method: keyof W.OpsAgentService, notes: Readonly<Record<string, string>> = {}) {
  const left = new Map(Object.entries(notes));
  const input = wireInput(OpsAgentService.method[method].input, left);
  if (left.size > 0) throw new Error(`${method}: no field ${[...left.keys()].join(', ')}`);
  return input;
}

/**
 * Home's answer to `method` with `input`, on `home`: the binding of the calling tool's own connection. The request is read
 * strictly first (a value the tool's schema let through but the descriptors refuse is invalid params, and Home is not
 * called); the answer is read as a reader of Home's newer answers reads it.
 */
export async function dispatch(
  home: W.OpsAgentService,
  method: keyof W.OpsAgentService,
  input: unknown,
): Promise<Record<string, unknown>> {
  const { input: requestSchema, output }: DescMethod = OpsAgentService.method[method];
  let request: unknown;
  try {
    request = toWire(requestSchema, fromWire(requestSchema, input, { strict: true }).message);
  } catch (error) {
    throw new ProtocolError(
      -32602,
      error instanceof WireJsonError ? `Invalid input: ${error.message}` : 'Invalid input.',
    );
  }
  const reply: unknown = await home[method](request as never);
  const answer: unknown = toWire(output, fromWire(output, reply).message);
  return answer as Record<string, unknown>;
}
