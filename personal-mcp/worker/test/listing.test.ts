import type { McpServer } from '@modelcontextprotocol/server';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { listed, listShort } from '../src/listing.ts';
import { createToolCaller, listTools } from './harness.ts';

/** What `shape` looks like in the list, by argument. */
const shown = (shape: z.ZodRawShape) =>
  listed(z.toJSONSchema(z.strictObject(shape), { io: 'input' }) as Parameters<typeof listed>[0]);

it('says what helps to fill an argument in, and leaves out what a caller knows', () => {
  expect(
    shown({
      text: z.string().min(1).max(80),
      state: z.enum(['open', 'done']).default('open'),
      whole: z.boolean().default(false),
      page_token: z.string().max(20).default(''),
      seq: z.number().int().min(0).optional(),
      hours: z.number().int().min(1).max(24),
    }),
  ).toEqual({
    type: 'object',
    properties: {
      text: { type: 'string', maxLength: 80 },
      state: { type: 'string', enum: ['open', 'done'], default: 'open' },
      whole: { type: 'boolean' },
      page_token: { type: 'string', maxLength: 20 },
      seq: { type: 'integer', minimum: 0 },
      hours: { type: 'integer', minimum: 1, maximum: 24 },
    },
    required: ['text', 'hours'],
  });
});

it('names a format instead of its pattern, and drops one that any copied id passes', () => {
  const { properties } = shown({
    request_id: z.uuid(),
    at: z.iso.datetime({ offset: true }),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    batch: z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
    event_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    note: z.string().regex(/^[\s\S]+$/),
  });
  expect(properties).toEqual({
    request_id: { type: 'string', format: 'uuid' },
    at: { type: 'string', format: 'date-time' },
    day: { type: 'string', format: 'date' },
    batch: { type: 'string', format: 'uuid' },
    event_id: { type: 'string' },
    note: { type: 'string' },
  });
});

it('keeps the pattern of what the caller makes up, or could not guess', () => {
  const patterns = {
    task: '^[a-z0-9]+(-[a-z0-9]+)*$',
    code: '^[a-z][a-z0-9_]{0,47}$',
    dedupe_key: '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$',
    item_id: '^M-[1-9][0-9]{0,9}$',
    watch: '^watches/[^/]+$',
  };
  const { properties } = shown(
    Object.fromEntries(Object.entries(patterns).map(([key, pattern]) => [key, z.string().regex(new RegExp(pattern))])),
  );
  for (const [key, pattern] of Object.entries(patterns))
    expect(new RegExp((properties?.[key] as { pattern: string }).pattern).source, key).toBe(new RegExp(pattern).source);
});

it('shows the one form of an argument that may also be empty, and every form of one that has several', () => {
  const { properties } = shown({
    due: z.union([z.literal(''), z.iso.date()]).describe('Empty clears it.'),
    label: z.string().max(9).nullable(),
    either: z.union([z.string().max(9), z.number().max(9)]),
  });
  expect(properties).toEqual({
    due: { type: 'string', format: 'date', description: 'Empty clears it.' },
    label: { type: 'string', maxLength: 9 },
    either: {
      anyOf: [
        { type: 'string', maxLength: 9 },
        { type: 'number', maximum: 9 },
      ],
    },
  });
});

it('keeps arguments whose names are words of a schema, and leaves the schema it was given alone', () => {
  const given = z.toJSONSchema(
    z.strictObject({ default: z.boolean(), pattern: z.string().optional(), minLength: z.literal(1).optional() }),
  ) as Parameters<typeof listed>[0];
  const before = JSON.stringify(given);
  expect(Object.keys(listed(given).properties ?? {})).toEqual(['default', 'pattern', 'minLength']);
  expect(JSON.stringify(given)).toBe(before);
});

it('still checks a call against the whole schema', async () => {
  const register = (server: McpServer) => {
    server.registerTool(
      'test_read',
      { inputSchema: z.strictObject({ id: z.string().regex(/^[A-Za-z0-9]+$/) }) },
      () => ({
        content: [],
      }),
    );
    listShort(server);
  };
  const [tool] = await listTools('synthetic', register);
  expect(tool?.inputSchema).toEqual({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] });
  const call = createToolCaller('synthetic', register);
  expect((await call('test_read', { id: 'A1' })).result?.isError).toBeUndefined();
  for (const input of [{ id: 'with space' }, { id: '' }, { id: 'A1', more: true }, {}])
    expect((await call('test_read', input)).result?.isError, JSON.stringify(input)).toBe(true);
});
