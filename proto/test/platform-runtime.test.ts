/** Browser and Python consumers share the bounded runtime observations' wire profile. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, test } from 'vitest';
import * as runtime from '../ts/platform/runtime/v1/runtime_pb.ts';
import type * as wire from '../ts/platform/runtime/v1/runtime_wire.ts';
import { fromWire, toWire } from '../ts/wire-json.ts';

const FIXTURES = join(import.meta.dirname, '../../contracts/platform-runtime-v1/fixtures');

describe('platform runtime wire profile', () => {
  test('ready, unknown and missing fixtures round-trip in the browser codec', () => {
    for (const name of readdirSync(FIXTURES)
      .filter((name) => name.endsWith('.json'))
      .sort()) {
      const value: unknown = JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
      const read = fromWire(runtime.NodeStatusSchema, value, { strict: true });
      expect(read.unrecognized).toEqual([]);
      const written = toWire(runtime.NodeStatusSchema, read.message);
      expectTypeOf(written).toEqualTypeOf<wire.NodeStatus>();
      expect(written, name).toEqual(value);
    }
  });
});
