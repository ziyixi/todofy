/**
 * The shared edge cases of the wire JSON profile (testdata/wire-profile-cases.json). The Python twin,
 * test/python/test_wire_profile_cases.py, runs the same file, so the two codecs give the same verdict and
 * the same bytes on every case: timestamps, integer and double spellings, enum look-alikes, maps, missing
 * REQUIRED fields, and the value rules and relations of common/wire/v1/wire.proto (prototest/v1/rules.proto).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import type { DescMessage } from '@bufbuild/protobuf';
import { BookCardSchema, BookSchema } from '../ts/prototest/v1/prototest_pb.ts';
import { LabelSchema, NoteSchema, ParcelSchema } from '../ts/prototest/v1/rules_pb.ts';
import { TaskIntentRefSchema, TaskIntentResultSchema, TaskIntentSchema } from '../ts/prototest/v1/intent_pb.ts';
import { conformWire, fromWire, toWire, WireJsonError } from '../ts/wire-json.ts';
import { CASES_FILE } from './fixtures.ts';

interface Case {
  readonly name: string;
  /** A fixture of prototest/v1 by its full name. */
  readonly message: keyof typeof SCHEMAS;
  readonly strict: boolean;
  readonly input: unknown;
  readonly wire?: unknown;
  readonly unrecognized?: readonly string[];
  readonly error?: true;
}

const SCHEMAS = {
  'prototest.v1.TaskIntent': TaskIntentSchema,
  'prototest.v1.TaskIntentRef': TaskIntentRefSchema,
  'prototest.v1.TaskIntentResult': TaskIntentResultSchema,
  'prototest.v1.Book': BookSchema,
  'prototest.v1.BookCard': BookCardSchema,
  'prototest.v1.Parcel': ParcelSchema,
  'prototest.v1.Label': LabelSchema,
  'prototest.v1.Note': NoteSchema,
} satisfies Record<string, DescMessage>;
const { cases } = JSON.parse(readFileSync(CASES_FILE, 'utf8')) as { cases: Case[] };

describe('wire profile edge cases shared with Python', () => {
  test('the file has every case, each under its own name', () => {
    // 34 when this suite was ported from the spike; cases are only ever added (test/python checks the same).
    expect(cases.length).toBeGreaterThanOrEqual(34);
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  });

  test.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const schema: DescMessage = SCHEMAS[c.message];
    if (c.error === true) {
      expect(() => fromWire(schema, c.input, { strict: c.strict })).toThrow(WireJsonError);
      return;
    }
    const read = fromWire(schema, c.input, { strict: c.strict });
    expect(read.unrecognized).toEqual(c.unrecognized);
    // A lenient read is passed on as read (WriteOptions.lenient).
    expect(JSON.stringify(toWire(schema, read.message, { lenient: !c.strict }))).toBe(JSON.stringify(c.wire));
  });

  test('conformWire answers every input as a lenient read and its write do', () => {
    const outcome = (run: () => unknown): string => {
      try {
        return JSON.stringify(run());
      } catch (error) {
        if (error instanceof WireJsonError) return error.message;
        throw error;
      }
    };
    for (const c of cases) {
      const schema: DescMessage = SCHEMAS[c.message];
      const steps = outcome(() => toWire(schema, fromWire(schema, c.input).message, { lenient: true }));
      expect(
        outcome(() => conformWire(schema, c.input)),
        c.name,
      ).toBe(steps);
    }
  });
});
