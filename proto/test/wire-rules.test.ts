/**
 * The value rules beyond the shared read cases (testdata/wire-profile-cases.json): a write checks them too, so a
 * producer bug never reaches the wire; a consumer passes on what it read (WriteOptions.lenient); errors name a path
 * and a rule, never the value; producers read bounds from the descriptors (fieldRules); the relations between fields
 * and a list written even when empty; an update's resource without some of its REQUIRED fields; and a service binding's
 * arguments follow (common.wire.v1.method).positional. test/python/test_wire_rules.py is the Python twin (it has no
 * partial read: only the TypeScript transcoder reads updates).
 */
import { create, createFileRegistry, type DescMessage } from '@bufbuild/protobuf';
import {
  FieldDescriptorProto_Label as L,
  FieldDescriptorProto_Type as T,
  FileDescriptorProtoSchema,
} from '@bufbuild/protobuf/wkt';
import { describe, expect, test } from 'vitest';
import { BookSchema, ShelfSchema } from '../ts/prototest/v1/prototest_pb.ts';
import {
  file_prototest_v1_rules,
  LabelSchema,
  NoteSchema,
  Parcel_Status,
  ParcelLineSchema,
  ParcelSchema,
  ParcelService,
  Priority,
  TrackRequestSchema,
} from '../ts/prototest/v1/rules_pb.ts';
import {
  conformWire,
  fieldRules,
  formatMatches,
  fromWire,
  fromWireArguments,
  prepareWire,
  toWire,
  toWireArguments,
  WireJsonError,
} from '../ts/wire-json.ts';
import { isRuleless, ruledFields } from '../ts/wire-rules.ts';

const sent = {
  status: Parcel_Status.SENT,
  code: 'box_1',
  trackingId: 'AB1234',
  attempts: 1,
  weights: { base: 1 },
};

describe('a write checks the rules', () => {
  test('a valid message is written', () => {
    expect(toWire(ParcelSchema, create(ParcelSchema, sent))).toEqual({
      status: 'sent',
      code: 'box_1',
      tracking_id: 'AB1234',
      attempts: 1,
      weights: { base: 1 },
    });
  });

  test.each([
    ['a format', { code: 'Box 1' }, 'code: does not match Code'],
    ['a case presence', { trackingId: undefined }, 'tracking_id: required when the discriminator is sent'],
    ['a case bound', { attempts: 0 }, 'attempts: below the minimum'],
    [
      'an open list (a producer keeps to it)',
      { status: Parcel_Status.LOST, trackingId: undefined, reason: 'burnt' },
      'reason: not an allowed value',
    ],
    ['a map key', { weights: { base: 1, 'owner@example.com': 2 } }, 'weights{}: a key does not match Code'],
    ['a nested message', { lines: [{ sku: 'pen', quantity: 100 }] }, 'lines[0].quantity: above the maximum'],
    [
      "a case's empty list",
      { status: Parcel_Status.WAITING, trackingId: undefined, attempts: 0, lines: [{ sku: 'pen', quantity: 1 }] },
      'lines: not empty when the discriminator is waiting',
    ],
  ])('%s', (_name, change, error) => {
    const message = create(ParcelSchema, { ...sent, ...change });
    expect(() => toWire(ParcelSchema, message)).toThrow(new WireJsonError(error));
  });

  test('an error names the path and the rule, never the value', () => {
    const message = create(ParcelSchema, { ...sent, weights: { base: 1, 'Mail from boss@example.com': 2 } });
    expect(() => toWire(ParcelSchema, message)).toThrow(WireJsonError);
    try {
      toWire(ParcelSchema, message);
    } catch (error) {
      expect(String(error)).not.toContain('boss');
    }
  });

  test('a consumer passes on a value of an open list it read (lenient write), never a broken format', () => {
    const read = fromWire(ParcelSchema, {
      status: 'lost',
      code: 'box_1',
      tracking_id: null,
      attempts: 2,
      reason: 'burnt',
      weights: { base: 1 },
    });
    expect(toWire(ParcelSchema, read.message, { lenient: true }).reason).toBe('burnt');
    expect(() => toWire(ParcelSchema, read.message)).toThrow(WireJsonError);
    expect(() =>
      toWire(ParcelSchema, create(ParcelSchema, { ...read.message, reason: 'Burnt' }), { lenient: true }),
    ).toThrow(WireJsonError);
  });
});

describe('non_null fields and closed enums', () => {
  const label = {
    priority: Priority.HIGH,
    status: Parcel_Status.SENT,
    line: create(ParcelLineSchema, { sku: 'pen', quantity: 2 }),
  };
  const waiting = { status: 'waiting', code: 'box_1', tracking_id: null, attempts: 0, weights: { base: 1 } };

  test('a write refuses a non_null field without a value, a lenient one too', () => {
    expect(toWire(LabelSchema, create(LabelSchema, label))).toEqual({
      priority: 'high',
      status: 'sent',
      line: { sku: 'pen', quantity: 2 },
      previous: null,
    });
    for (const [change, error] of [
      [{ priority: Priority.UNSPECIFIED }, 'priority: required'],
      [{ status: Parcel_Status.UNSPECIFIED }, 'status: required'],
      [{ line: undefined }, 'line: required'],
    ] as const) {
      const message = create(LabelSchema, { ...label, ...change });
      expect(() => toWire(LabelSchema, message), error).toThrow(new WireJsonError(error));
      expect(() => toWire(LabelSchema, message, { lenient: true }), error).toThrow(new WireJsonError(error));
    }
  });

  test('a lenient read refuses null where non_null, and names the path', () => {
    const wire = toWire(LabelSchema, create(LabelSchema, label));
    for (const name of ['priority', 'status', 'line']) {
      expect(() => fromWire(LabelSchema, { ...wire, [name]: null }), name).toThrow(
        new WireJsonError(`${name}: required`),
      );
    }
  });

  test('a newer name of an open non_null enum is read, but cannot be passed on', () => {
    // The value is a value (non_null holds on the read); this build cannot write it, so passing it on is refused rather
    // than turned into null. A contract whose consumers pass messages on closes such an enum instead.
    const read = fromWire(LabelSchema, { ...toWire(LabelSchema, create(LabelSchema, label)), status: 'returned' });
    expect(read.unrecognized).toEqual(['status']);
    expect(() => toWire(LabelSchema, read.message, { lenient: true })).toThrow(new WireJsonError('status: required'));
    expect(() =>
      conformWire(LabelSchema, { ...toWire(LabelSchema, create(LabelSchema, label)), status: 'returned' }),
    ).toThrow(new WireJsonError('status: required'));
  });

  test('a closed enum refuses an unknown name on every read', () => {
    for (const strict of [false, true]) {
      expect(() =>
        fromWire(LabelSchema, { ...toWire(LabelSchema, create(LabelSchema, label)), priority: 'urgent' }, { strict }),
      ).toThrow(new WireJsonError('priority: unknown enum value'));
    }
  });

  test('a list item after a dropped enum name is checked at its own index', () => {
    expect(() => fromWire(ParcelSchema, { ...waiting, next: ['zzz_new', 'waiting'] })).toThrow(
      new WireJsonError('next[1]: not an allowed value'),
    );
    expect(() => fromWire(ParcelSchema, { ...waiting, next: ['sent', 'zzz_a', 'zzz_b', 'waiting'] })).toThrow(
      new WireJsonError('next[3]: not an allowed value'),
    );
    const read = fromWire(ParcelSchema, { ...waiting, next: ['zzz_new', 'sent'] });
    expect([read.message.next, read.unrecognized]).toEqual([[Parcel_Status.SENT], ['next[0]']]);
  });
});

describe('the relations between fields and write_empty', () => {
  const note = { title: 't' };

  test('a write checks the relations, a lenient one too, and names the rule', () => {
    for (const [change, error] of [
      [{ title: ' ', body: undefined }, '$: no value of title, body matches Visible'],
      [{ title: '', body: '   ' }, '$: no value of title, body matches Visible'],
      [{ cut: true }, 'length: required when cut is true'],
    ] as const) {
      const message = create(NoteSchema, { ...note, ...change });
      expect(() => toWire(NoteSchema, message), error).toThrow(new WireJsonError(error));
      expect(() => toWire(NoteSchema, message, { lenient: true }), error).toThrow(new WireJsonError(error));
    }
  });

  test('a lenient read checks the relations too', () => {
    expect(() => fromWire(NoteSchema, { title: '', body: ' ', newer: 1 })).toThrow(
      new WireJsonError('$: no value of title, body matches Visible'),
    );
    expect(() => fromWire(NoteSchema, { title: 't', cut: true, newer: 1 })).toThrow(
      new WireJsonError('length: required when cut is true'),
    );
  });

  test('write_empty writes an empty list, and a read takes its absence', () => {
    expect(toWire(NoteSchema, create(NoteSchema, note))).toEqual({ title: 't', flags: [] });
    expect(fromWire(NoteSchema, { title: 't' }, { strict: true }).message.flags).toEqual([]);
    expect(fieldRules(NoteSchema.field.flags).writeEmpty).toBe(true);
  });

  test('a field named like a Python keyword is an ordinary field here', () => {
    expect(toWire(NoteSchema, create(NoteSchema, { ...note, from: ['a@example.org'] }))).toEqual({
      title: 't',
      flags: [],
      from: ['a@example.org'],
    });
  });

  test('[\\s\\S] matches every character after the first visible one, above U+FFFF and lone surrogates included', () => {
    for (const text of [' \u{10ffff}', ' \u{1f600}', ' \ud800', ' \uffff\n', '\u{1f600}', 'a\u{1f600}b\u2028'])
      expect(formatMatches(file_prototest_v1_rules, 'Visible', text), text).toBe(true);
    expect(formatMatches(file_prototest_v1_rules, 'Visible', '   ')).toBe(false);
  });
});

describe('a message type no rule reaches is not walked', () => {
  // A type with no rule of its own that reaches ParcelLine's rules through a list, a map and itself (descriptors made
  // in the test).
  const registry = createFileRegistry(
    create(FileDescriptorProtoSchema, {
      name: 'fixture/v1/wrapper.proto',
      package: 'fixture.v1',
      syntax: 'proto3',
      dependency: ['prototest/v1/rules.proto'],
      messageType: [
        {
          name: 'Wrapper',
          field: [
            {
              name: 'lines',
              number: 1,
              type: T.MESSAGE,
              label: L.REPEATED,
              typeName: '.prototest.v1.ParcelLine',
              jsonName: 'lines',
            },
            {
              name: 'by_sku',
              number: 2,
              type: T.MESSAGE,
              label: L.REPEATED,
              typeName: '.fixture.v1.Wrapper.BySkuEntry',
              jsonName: 'bySku',
            },
            {
              name: 'inner',
              number: 3,
              type: T.MESSAGE,
              label: L.OPTIONAL,
              typeName: '.fixture.v1.Wrapper',
              jsonName: 'inner',
            },
          ],
          nestedType: [
            {
              name: 'BySkuEntry',
              options: { mapEntry: true },
              field: [
                { name: 'key', number: 1, type: T.STRING, label: L.OPTIONAL, jsonName: 'key' },
                {
                  name: 'value',
                  number: 2,
                  type: T.MESSAGE,
                  label: L.OPTIONAL,
                  typeName: '.prototest.v1.ParcelLine',
                  jsonName: 'value',
                },
              ],
            },
          ],
        },
      ],
    }),
    (name) => (name === 'prototest/v1/rules.proto' ? file_prototest_v1_rules : undefined),
  );
  const wrapper = registry.getMessage('fixture.v1.Wrapper');
  if (wrapper === undefined) throw new Error('no Wrapper');
  const line = { sku: 'pen', quantity: 100 };

  test('only a type that reaches no rule counts as ruleless', () => {
    expect([BookSchema, ShelfSchema].map(isRuleless)).toEqual([true, true]);
    expect([ParcelSchema, ParcelLineSchema, LabelSchema, wrapper].map(isRuleless)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  test('only the fields a rule can refuse are read: their own rule, or one their messages reach', () => {
    const names = (desc: DescMessage): string[] => ruledFields(desc).map((field) => field.name);
    expect(LabelSchema.fields.map((field) => field.name)).toEqual(['priority', 'status', 'line', 'previous']);
    expect(names(LabelSchema)).toEqual(['priority', 'status', 'line']);
    expect(names(wrapper)).toEqual(['lines', 'by_sku', 'inner']);
    expect(names(BookSchema)).toEqual([]);
  });

  test('rules are checked through a type without rules of its own: a list, a map and a cycle', () => {
    prepareWire(wrapper);
    for (const [value, wire, error] of [
      [{ lines: [line] }, { lines: [line] }, 'lines[0].quantity: above the maximum'],
      [{ bySku: { pen: line } }, { by_sku: { pen: line } }, 'by_sku{}.quantity: above the maximum'],
      [
        { inner: { inner: { lines: [line] } } },
        { inner: { inner: { lines: [line] } } },
        'inner.inner.lines[0].quantity: above the maximum',
      ],
    ] as const) {
      expect(() => toWire(wrapper, create(wrapper, value)), error).toThrow(new WireJsonError(error));
      expect(() => fromWire(wrapper, wire), error).toThrow(new WireJsonError(error));
    }
    expect(toWire(wrapper, create(wrapper, { inner: { lines: [{ sku: 'pen', quantity: 2 }] } }))).toEqual({
      inner: { lines: [{ sku: 'pen', quantity: 2 }] },
    });
  });
});

describe('the REQUIRED fields an update with a field mask leaves out', () => {
  // A request whose resources have REQUIRED fields with rules of every kind (descriptors made in the test).
  const resources = ['Label', 'Note'].map((name, i) => ({
    name: name.toLowerCase(),
    number: i + 1,
    type: T.MESSAGE,
    label: L.OPTIONAL,
    typeName: `.prototest.v1.${name}`,
    jsonName: name.toLowerCase(),
  }));
  const update = createFileRegistry(
    create(FileDescriptorProtoSchema, {
      name: 'fixture/v1/update.proto',
      package: 'fixture.v1',
      syntax: 'proto3',
      dependency: ['prototest/v1/rules.proto'],
      messageType: [{ name: 'Update', field: resources }],
    }),
    (name) => (name === 'prototest/v1/rules.proto' ? file_prototest_v1_rules : undefined),
  ).getMessage('fixture.v1.Update');
  if (update === undefined) throw new Error('no Update');
  const read = (partial: string, resource: Readonly<Record<string, unknown>>) =>
    fromWire(update, { [partial]: resource }, { strict: true, partial });

  test('break no rule: they keep the value they have', () => {
    // non_null (priority, status, line), a format (line.sku) and an any_match group (title).
    for (const [name, resource] of [
      ['label', {}],
      ['label', { status: 'sent' }],
      ['label', { line: { quantity: 2 } }],
      ['note', { body: ' ' }],
    ] as const)
      expect(() => read(name, resource), JSON.stringify(resource)).not.toThrow();
  });

  test('take no rule away from what is sent', () => {
    for (const [name, resource, error] of [
      ['label', { line: { quantity: 100 } }, 'label.line.quantity: above the maximum'],
      ['label', { line: { sku: 'A pen' } }, 'label.line.sku: does not match Code'],
      ['label', { priority: null }, 'label.priority: null'],
      ['note', { title: ' ' }, 'note: no value of title, body matches Visible'],
      ['note', { cut: true }, 'note.length: required when cut is true'],
    ] as const)
      expect(() => read(name, resource), error).toThrow(new WireJsonError(error));
  });

  test('are missing in every other read', () => {
    expect(() => fromWire(update, { label: { status: 'sent' } }, { strict: true })).toThrow(
      new WireJsonError('label.priority: missing'),
    );
    expect(() => fromWire(update, { label: { status: 'sent' }, note: {} }, { strict: true, partial: 'label' })).toThrow(
      new WireJsonError('note.title: missing'),
    );
  });
});

describe('producers read bounds from the descriptors', () => {
  test('fieldRules answers what the .proto file states', () => {
    expect(fieldRules(ParcelSchema.field.tags).maxItems).toBe(3);
    expect(fieldRules(ParcelSchema.field.weights).requiredKeys).toEqual(['base']);
    expect(fieldRules(ParcelSchema.field.score).maximum).toBe(1);
    // A field without rules answers the defaults.
    expect(fieldRules(ParcelSchema.field.counts).maxItems).toBe(0);
  });

  test("formatMatches checks a value against a file's format, anchored, with its length", () => {
    expect(formatMatches(file_prototest_v1_rules, 'Code', 'box_1')).toBe(true);
    for (const value of ['Box', 'box\n', '', 'a'.repeat(17)])
      expect(formatMatches(file_prototest_v1_rules, 'Code', value), value).toBe(false);
    expect(formatMatches(file_prototest_v1_rules, 'Tracking', 'AB123456')).toBe(true);
    expect(formatMatches(file_prototest_v1_rules, 'Tracking', 'AB1234567')).toBe(false);
    expect(() => formatMatches(file_prototest_v1_rules, 'Nope', 'x')).toThrow(/no format Nope/);
  });
});

describe('service binding arguments', () => {
  test('a positional method passes its fields, an empty one nothing', () => {
    expect(toWireArguments(ParcelService.method.ping, create(ParcelService.method.ping.input))).toEqual([]);
    expect(
      toWireArguments(ParcelService.method.track, create(TrackRequestSchema, { trackingId: 'AB1234', attempts: 2 })),
    ).toEqual(['AB1234', 2]);
    // An implicit field at its default is omitted on the wire: an absent (undefined) argument.
    expect(toWireArguments(ParcelService.method.track, create(TrackRequestSchema, { trackingId: 'AB1234' }))).toEqual([
      'AB1234',
      undefined,
    ]);
  });

  test('any other method passes its request as one wire object', () => {
    expect(toWireArguments(ParcelService.method.send, create(ParcelSchema, sent))).toEqual([
      toWire(ParcelSchema, create(ParcelSchema, sent)),
    ]);
  });

  test('a receiver reads the arguments strictly, with the rules', () => {
    expect(fromWireArguments(ParcelService.method.track, ['AB1234']).trackingId).toBe('AB1234');
    expect(fromWireArguments(ParcelService.method.track, ['AB1234', 3]).attempts).toBe(3);
    expect(fromWireArguments(ParcelService.method.ping, []).$typeName).toBe('prototest.v1.PingRequest');
    for (const args of [[], ['ab1234'], [7], ['AB1234', 1, 'extra'], ['AB1234', -1]]) {
      expect(() => fromWireArguments(ParcelService.method.track, args), JSON.stringify(args)).toThrow(WireJsonError);
    }
    expect(() => fromWireArguments(ParcelService.method.ping, ['x'])).toThrow(WireJsonError);
    expect(fromWireArguments(ParcelService.method.send, [toWire(ParcelSchema, create(ParcelSchema, sent))]).code).toBe(
      'box_1',
    );
    expect(() => fromWireArguments(ParcelService.method.send, [])).toThrow(WireJsonError);
    expect(() =>
      fromWireArguments(ParcelService.method.send, [{ ...toWire(ParcelSchema, create(ParcelSchema, sent)), extra: 1 }]),
    ).toThrow(WireJsonError);
  });
});
