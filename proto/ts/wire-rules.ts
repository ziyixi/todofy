/**
 * The value rules of the wire JSON profile (common/wire/v1/wire.proto, proto/README.md): what a contract states
 * next to its fields, checked on a message the codec has just read or is about to write (wire-json.ts calls
 * `ruleViolation`; nothing else needs to). Its Python twin is the rule part of
 * proto/python/src/ziyixi_proto/wire_json.py, and testdata/wire-profile-cases.json runs in both.
 *
 * - A rule never converts: the first rule a message breaks is reported as `<path>: <rule>`, never with the
 *   value (a path and a rule name carry no data), and the codec refuses the message.
 * - A union (Message.discriminator) checks a field's cases only when the reader knows the discriminator's
 *   value: a lenient read of a newer producer's value (read as the zero value, listed in `unrecognized`) checks
 *   the fields' own rules and no case.
 * - An enum field whose wire name the reader did not know (lenient only) has a value, but none to check. A list item
 *   the read dropped for that reason keeps its index: the next item is checked as `<path>[<its own index>]`.
 * - Field.non_null: a REQUIRED enum or message field always has a value, whatever the discriminator (null is refused
 *   on every read and write).
 * - Field.open lets a lenient read (a consumer) accept a value outside `allowed`: the list is what producers of
 *   this build write; writes and strict reads keep to it.
 * - CaseRules.empty refuses a list or map with an item or entry in its case.
 * - Two relations between fields, checked whatever the reader knows: Field.present_when (a field has a value whenever a
 *   bool field of its message is true) and Message.any_match (one field of each group has a value that matches the
 *   group's format), the latter after the message's fields.
 * - A partial read (the resource of an update with a field mask) names the REQUIRED fields the sender left out: they
 *   keep their stored value, so no rule reads them, nor an any_match group that needs one.
 *
 * The rules are read from the descriptors (getOption) once per field and cached; a regular expression is
 * compiled once per format. A message whose type reaches no rule (isRuleless; most API answers) is not walked at
 * all. Rule mistakes (an unknown format, a case on a field that has no presence) stop generation
 * (proto/tools/wire_rules.py), so they cannot reach this code from a generated descriptor.
 */
import {
  getOption,
  hasOption,
  ScalarType,
  type DescEnum,
  type DescField,
  type DescFile,
  type DescMessage,
} from '@bufbuild/protobuf';
import type { ReflectList, ReflectMap, ReflectMessage } from '@bufbuild/protobuf/reflect';
import { FeatureSet_FieldPresence } from '@bufbuild/protobuf/wkt';
import {
  field as fieldOption,
  formats as formatsOption,
  message as messageOption,
  Presence,
  type CaseRules,
  type Field,
} from './common/wire/v1/wire_pb.ts';
import { field_behavior, FieldBehavior } from './google/api/field_behavior_pb.ts';

/** FeatureSet.FieldPresence.IMPLICIT: a proto3 scalar without `optional` (its default value is "unset"). */
const IMPLICIT = FeatureSet_FieldPresence.IMPLICIT;

interface Format {
  readonly name: string;
  readonly regex: RegExp;
  readonly maxLength: number;
}

interface Bounds {
  readonly allowed: ReadonlySet<string> | null;
  readonly minimum: number | undefined;
  readonly maximum: number | undefined;
}

interface CompiledCase extends Bounds {
  readonly when: ReadonlySet<string>;
  readonly presence: Presence;
  /** A list or map has no items or entries in this case (CaseRules.empty). */
  readonly empty: boolean;
}

interface Compiled extends Bounds {
  readonly format: Format | null;
  readonly open: boolean;
  readonly maxItems: number;
  readonly unique: boolean;
  readonly keyFormat: Format | null;
  readonly requiredKeys: readonly string[];
  readonly keepOrder: boolean;
  readonly cases: readonly CompiledCase[];
  readonly otherwise: Presence;
  readonly nonNull: boolean;
  /** Written even when empty (a list or map that is not REQUIRED). */
  readonly writeEmpty: boolean;
  /** The bool field of the same message that, when true, gives this field a value (Field.present_when). */
  readonly presentWhen: DescField | null;
}

/** One group of Message.any_match: one of `fields` has a value that matches `format`. */
interface AnyMatch {
  readonly fields: readonly DescField[];
  readonly format: Format;
  /** "<field>, <field> matches <format>", for the violation. */
  readonly rule: string;
}

const NONE: Compiled = {
  format: null,
  allowed: null,
  open: false,
  minimum: undefined,
  maximum: undefined,
  maxItems: 0,
  unique: false,
  keyFormat: null,
  requiredKeys: [],
  keepOrder: false,
  cases: [],
  otherwise: Presence.UNSPECIFIED,
  nonNull: false,
  writeEmpty: false,
  presentWhen: null,
};

const compiledFields = new WeakMap<DescField, Compiled>();
const requiredFields = new WeakMap<DescField, boolean>();
const fileFormats = new WeakMap<DescFile, ReadonlyMap<string, Format>>();
/** A message's own rules (common.wire.v1.Message), read from its options once. */
interface MessageRules {
  readonly discriminator: DescField | null;
  readonly anyMatch: readonly AnyMatch[];
}

const messageRules = new WeakMap<DescMessage, MessageRules>();

/** The rules of `field` as written in its .proto file (every rule unset when it has none). */
export function fieldRules(field: DescField): Field {
  return getOption(field, fieldOption);
}

/**
 * Whether `value` matches the format `name` of `file` ((common.wire.v1.formats)). A producer checks a name it did not
 * choose before writing it (a metric key, a stored error code) with this, so the contract's pattern stays the one
 * definition. Throws for a format the file does not define.
 */
export function formatMatches(file: DescFile, name: string, value: string): boolean {
  const format = formatsOf(file).get(name);
  if (format === undefined) throw new Error(`no format ${name} in ${file.name}`);
  return matches(format, value);
}

/** Whether a map field writes its entries in the order they were set (Field.keep_order). */
export function keepsOrder(field: DescField): boolean {
  return compiled(field).keepOrder;
}

/** Whether a list or map that is not REQUIRED is written even when empty (Field.write_empty). */
export function writesEmpty(field: DescField): boolean {
  return compiled(field).writeEmpty;
}

function formatsOf(file: DescFile): ReadonlyMap<string, Format> {
  let formats = fileFormats.get(file);
  if (formats === undefined) {
    formats = new Map(
      getOption(file, formatsOption).map((f) => [
        f.name,
        { name: f.name, regex: new RegExp(`^(?:${f.pattern})$`, 'u'), maxLength: f.maxLength },
      ]),
    );
    fileFormats.set(file, formats);
  }
  return formats;
}

function formatNamed(field: DescField, name: string): Format | null {
  if (name === '') return null;
  const format = formatsOf(field.parent.file).get(name);
  if (format === undefined) throw new Error(`${field.toString()}: no format ${name} in ${field.parent.file.name}`);
  return format;
}

function bounds(rules: Field | CaseRules | undefined): Bounds {
  return {
    allowed: rules !== undefined && rules.allowed.length > 0 ? new Set(rules.allowed) : null,
    minimum: rules?.minimum,
    maximum: rules?.maximum,
  };
}

function compiled(field: DescField): Compiled {
  let rules = compiledFields.get(field);
  if (rules === undefined) {
    const option = fieldRules(field);
    rules = !hasOption(field, fieldOption)
      ? NONE
      : {
          ...bounds(option),
          format: formatNamed(field, option.format),
          open: option.open,
          maxItems: option.maxItems,
          unique: option.unique,
          keyFormat: formatNamed(field, option.keyFormat),
          requiredKeys: option.requiredKeys,
          keepOrder: option.keepOrder,
          cases: option.cases.map((c) => ({
            ...bounds(c.rules),
            when: new Set(c.when),
            presence: c.presence,
            empty: c.rules?.empty ?? false,
          })),
          otherwise: option.otherwise,
          nonNull: option.nonNull,
          writeEmpty: option.writeEmpty,
          presentWhen: option.presentWhen === '' ? null : fieldNamed(field.parent, option.presentWhen),
        };
    compiledFields.set(field, rules);
  }
  return rules;
}

function fieldNamed(desc: DescMessage, name: string): DescField {
  const found = desc.fields.find((f) => f.name === name);
  if (found === undefined) throw new Error(`${desc.typeName}: no field ${name}`);
  return found;
}

function rulesOf(desc: DescMessage): MessageRules {
  let rules = messageRules.get(desc);
  if (rules === undefined) {
    const option = getOption(desc, messageOption);
    rules = {
      discriminator:
        option.discriminator === '' ? null : (desc.fields.find((f) => f.name === option.discriminator) ?? null),
      anyMatch: option.anyMatch.map((group) => {
        const format = formatsOf(desc.file).get(group.format);
        if (format === undefined) throw new Error(`${desc.typeName}: no format ${group.format} in ${desc.file.name}`);
        return {
          fields: group.fields.map((name) => fieldNamed(desc, name)),
          format,
          rule: `${group.fields.join(', ')} matches ${group.format}`,
        };
      }),
    };
    messageRules.set(desc, rules);
  }
  return rules;
}

/** The wire name of an enum value (the profile's rule: the name without the enum's prefix, in lower case). */
function wireName(desc: DescEnum, number: number): string | undefined {
  const value = desc.value[number];
  return value === undefined || number === 0
    ? undefined
    : value.name.slice((desc.sharedPrefix ?? '').length).toLowerCase();
}

interface Context {
  /** A lenient read (a consumer): Field.open lists are not checked. */
  readonly lenient: boolean;
  /** Paths of enum values the read did not know (lenient only). */
  readonly unrecognized: ReadonlySet<string>;
  /** Paths of the REQUIRED fields a partial read's sender left out: there is nothing of them to check. */
  readonly absent: ReadonlySet<string>;
}

/**
 * The first rule `r` breaks, as `<path>: <rule>`, or null. `lenient`: a lenient read, or the write of a message read
 * so (open allowed lists are not checked). `unrecognized` lists the paths a lenient read skipped
 * (wire-json.ts ReadResult.unrecognized), `absent` those a partial read's sender left out; a write passes neither.
 */
export function ruleViolation(
  r: ReflectMessage,
  lenient: boolean,
  unrecognized: readonly string[] = [],
  absent: readonly string[] = [],
): string | null {
  return checkMessage(r, '', { lenient, unrecognized: new Set(unrecognized), absent: new Set(absent) });
}

const ordered = new WeakMap<DescMessage, readonly DescField[]>();

/** The fields of `desc` in field-number order, the order both codecs check and write them in. */
export function byNumber(desc: DescMessage): readonly DescField[] {
  let fields = ordered.get(desc);
  if (fields === undefined) {
    fields = [...desc.fields].sort((a, b) => a.number - b.number);
    ordered.set(desc, fields);
  }
  return fields;
}

/** The message type of a message field, list or map (its items or values), if it has one. */
function messageOf(field: DescField): DescMessage | undefined {
  if (field.fieldKind === 'message') return field.message;
  if (field.fieldKind === 'list' && field.listKind === 'message') return field.message;
  return field.fieldKind === 'map' && field.mapKind === 'message' ? field.message : undefined;
}

/** `desc` and every message type a message of it reaches through message fields, list items and map values. */
export function reachableMessages(desc: DescMessage): DescMessage[] {
  const seen = new Set([desc]);
  for (const current of seen) {
    for (const field of current.fields) {
      const target = messageOf(field);
      if (target !== undefined) seen.add(target);
    }
  }
  return [...seen];
}

const ruleless = new WeakMap<DescMessage, boolean>();

/**
 * Whether no rule applies anywhere in a message of `desc`: neither it nor a message type it reaches has a rule of its
 * own, so checking one finds nothing and walks none of it. Most messages are such (a UI API's answer of hundreds of
 * items, often). Reads the rules of every message type it reaches, which fills the caches the checks read.
 */
export function isRuleless(desc: DescMessage): boolean {
  let value = ruleless.get(desc);
  if (value === undefined) {
    value = true;
    for (const message of reachableMessages(desc)) {
      const own = rulesOf(message);
      if (own.discriminator !== null || own.anyMatch.length > 0) value = false;
      for (const field of message.fields) if (compiled(field) !== NONE) value = false;
    }
    ruleless.set(desc, value);
  }
  return value;
}

const ruled = new WeakMap<DescMessage, readonly DescField[]>();

/**
 * The fields of `desc` a rule can refuse, in field-number order: those with a rule of their own and those whose messages
 * have one. A check does not read the others.
 */
export function ruledFields(desc: DescMessage): readonly DescField[] {
  let fields = ruled.get(desc);
  if (fields === undefined) {
    fields = byNumber(desc).filter((field) => {
      const target = messageOf(field);
      return compiled(field) !== NONE || (target !== undefined && !isRuleless(target));
    });
    ruled.set(desc, fields);
  }
  return fields;
}

function join(path: string, name: string): string {
  return path === '' ? name : `${path}.${name}`;
}

function checkMessage(r: ReflectMessage, path: string, context: Context): string | null {
  if (isRuleless(r.desc)) return null;
  const { discriminator, anyMatch } = rulesOf(r.desc);
  let variant: string | undefined;
  if (discriminator !== null && discriminator.fieldKind === 'enum') {
    const at = join(path, discriminator.name);
    if (!context.unrecognized.has(at)) variant = wireName(discriminator.enum, r.get(discriminator));
  }
  for (const field of ruledFields(r.desc)) {
    const at = join(path, field.name);
    const violation = context.absent.has(at) ? null : checkField(r, field, at, variant, context);
    if (violation !== null) return violation;
  }
  for (const group of anyMatch) {
    if (group.fields.some((f) => context.absent.has(join(path, f.name)))) continue;
    // A group names strings that are REQUIRED or declared `optional` (wire_rules.py): an implicit one always has a
    // value, an `optional` one only when set.
    if (
      !group.fields.some((f) => (f.presence === IMPLICIT || r.isSet(f)) && matches(group.format, r.get(f) as string))
    ) {
      return `${path === '' ? '$' : path}: no value of ${group.rule}`;
    }
  }
  return null;
}

/**
 * Whether `field` has a value: an enum other than its zero value (or one the read did not know), a set message or
 * `optional` scalar, an implicit scalar other than its default unless it is REQUIRED (the profile writes a REQUIRED
 * one always, so `"version": ""` is a value to check), and always a list or a map.
 */
function hasValue(r: ReflectMessage, field: DescField, at: string, context: Context): boolean {
  switch (field.fieldKind) {
    case 'enum':
      return r.get(field) !== 0 || context.unrecognized.has(at);
    case 'scalar':
      return r.isSet(field) || (field.presence === IMPLICIT && isRequired(field));
    case 'message':
      return r.isSet(field);
    default:
      return true;
  }
}

/** Whether `field` is REQUIRED (google.api.field_behavior), read from its options once. */
function isRequired(field: DescField): boolean {
  let required = requiredFields.get(field);
  if (required === undefined) {
    required = getOption(field, field_behavior).includes(FieldBehavior.REQUIRED);
    requiredFields.set(field, required);
  }
  return required;
}

/** What checking a field's values reads: its compiled rules, the active case's bounds and the read's context. */
interface Scope {
  readonly rules: Compiled;
  readonly extra: readonly Bounds[];
  readonly context: Context;
  /** The discriminator's value when its active case requires the list or map empty. */
  readonly emptyWhen?: string;
}

function checkField(
  r: ReflectMessage,
  field: DescField,
  at: string,
  variant: string | undefined,
  context: Context,
): string | null {
  const rules = compiled(field);
  const active = variant === undefined ? undefined : rules.cases.find((c) => c.when.has(variant));
  const has = hasValue(r, field, at, context);
  const missing = presenceViolation(r, { rules, active, variant, has, at });
  if (missing !== null || !has) return missing;
  const scope: Scope = {
    rules,
    extra: active === undefined ? [] : [active],
    context,
    ...(active?.empty === true ? { emptyWhen: variant ?? '' } : {}),
  };
  switch (field.fieldKind) {
    case 'scalar':
      return checkScalar(field.scalar, r.get(field), at, scope);
    case 'enum': {
      if (context.unrecognized.has(at)) return null; // a value this build does not know: nothing to compare
      const name = wireName(field.enum, r.get(field));
      return name === undefined ? null : checkAllowed(name, at, scope);
    }
    case 'message':
      return checkMessage(r.get(field), at, context);
    case 'list':
      return checkList(field, r.get(field), at, scope);
    case 'map':
      return checkMap(field, r.get(field), at, scope);
  }
}

/** Whether a list or map of `size` items breaks its rules' max_items. */
function tooMany(rules: Compiled, size: number): boolean {
  return rules.maxItems > 0 && size > rules.maxItems;
}

/** The violation of a field's presence rules (non-null, the discriminator's case, present_when), or null. */
function presenceViolation(
  r: ReflectMessage,
  field: {
    readonly rules: Compiled;
    readonly active: CompiledCase | undefined;
    readonly variant: string | undefined;
    readonly has: boolean;
    readonly at: string;
  },
): string | null {
  const { rules, active, variant, has, at } = field;
  const presence = variant === undefined ? Presence.UNSPECIFIED : (active?.presence ?? rules.otherwise);
  if (rules.nonNull && !has) return `${at}: required`;
  if (presence === Presence.REQUIRED && !has) return `${at}: required when the discriminator is ${variant ?? ''}`;
  if (presence === Presence.ABSENT && has) return `${at}: not allowed when the discriminator is ${variant ?? ''}`;
  if (rules.presentWhen !== null && !has && r.get(rules.presentWhen) === true)
    return `${at}: required when ${rules.presentWhen.name} is true`;
  return null;
}

function checkList(
  field: DescField & { fieldKind: 'list' },
  list: ReflectList,
  at: string,
  scope: Scope,
): string | null {
  const { rules, context } = scope;
  if (tooMany(rules, list.size)) return `${at}: more than ${String(rules.maxItems)} items`;
  if (scope.emptyWhen !== undefined && list.size > 0)
    return `${at}: not empty when the discriminator is ${scope.emptyWhen}`;
  const seen = new Set<unknown>();
  let i = 0;
  for (const item of list) {
    // A lenient read drops an enum item whose name it did not know (listed as `<path>[<index>]`): the kept items
    // keep their own indexes, so each is checked, and reported, where it was on the wire.
    while (context.unrecognized.has(`${at}[${String(i)}]`)) i++;
    const itemAt = `${at}[${String(i++)}]`;
    if (rules.unique) {
      if (seen.has(item)) return `${at}: items are not unique`;
      seen.add(item);
    }
    const violation = checkItem(field, item, itemAt, scope);
    if (violation !== null) return violation;
  }
  return null;
}

function checkItem(field: DescField & { fieldKind: 'list' }, item: unknown, at: string, scope: Scope): string | null {
  if (field.listKind === 'message') return checkMessage(item as ReflectMessage, at, scope.context);
  if (field.listKind === 'enum') {
    const name = wireName(field.enum, item as number);
    return name === undefined ? null : checkAllowed(name, at, scope);
  }
  return checkScalar(field.scalar, item, at, scope);
}

function checkMap(field: DescField & { fieldKind: 'map' }, map: ReflectMap, at: string, scope: Scope): string | null {
  const { rules, context } = scope;
  if (tooMany(rules, map.size)) return `${at}: more than ${String(rules.maxItems)} entries`;
  if (scope.emptyWhen !== undefined && map.size > 0)
    return `${at}: not empty when the discriminator is ${scope.emptyWhen}`;
  for (const key of rules.requiredKeys) if (!map.has(key)) return `${at}: lacks a required key`;
  const entryAt = `${at}{}`;
  const values: Scope = { ...scope, rules: { ...rules, format: null, allowed: null } };
  for (const [key, value] of map) {
    if (rules.keyFormat !== null && !matches(rules.keyFormat, key as string))
      return `${entryAt}: a key does not match ${rules.keyFormat.name}`;
    let violation: string | null = null;
    if (field.mapKind === 'message') violation = checkMessage(value as ReflectMessage, entryAt, context);
    else if (field.mapKind === 'scalar') violation = checkScalar(field.scalar, value, entryAt, values);
    if (violation !== null) return violation;
  }
  return null;
}

function matches(format: Format, value: string): boolean {
  return format.regex.test(value) && (format.maxLength === 0 || codePointLength(value) <= format.maxLength);
}

/** The length of `value` in code points, as Python's len() counts a str (a string iterates by code point). */
function codePointLength(value: string): number {
  let length = 0;
  for (let i = 0; i < value.length; i += (value.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) length += 1;
  return length;
}

function checkAllowed(value: string, at: string, scope: Scope): string | null {
  const { rules, extra, context } = scope;
  if (context.lenient && rules.open) return null;
  for (const b of [rules, ...extra])
    if (b.allowed !== null && !b.allowed.has(value)) return `${at}: not an allowed value`;
  return null;
}

function checkScalar(scalar: ScalarType, value: unknown, at: string, scope: Scope): string | null {
  const { rules, extra } = scope;
  if (scalar === ScalarType.STRING) {
    if (rules.format !== null && !matches(rules.format, value as string))
      return `${at}: does not match ${rules.format.name}`;
    return checkAllowed(value as string, at, scope);
  }
  if (typeof value === 'number') {
    for (const b of [rules, ...extra]) {
      if (b.minimum !== undefined && value < b.minimum) return `${at}: below the minimum`;
      if (b.maximum !== undefined && value > b.maximum) return `${at}: above the maximum`;
    }
  }
  return null;
}
