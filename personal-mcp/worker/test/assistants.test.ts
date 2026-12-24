import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  assistantOfName,
  AssistantStore,
  type Client,
  clientIn,
  clientOf,
  CLIENTS_MAX,
  SEEN_STEP_MS,
} from '../src/assistants.ts';
import { createTestWorkStorage, createToolCaller } from './harness.ts';

const NOW = Date.parse('2026-12-22T18:00:00Z');
const client = (name: string, version = '1'): Client => ({ name, version });
const meta = (info: unknown) => ({ 'io.modelcontextprotocol/clientInfo': info });

it('names an assistant by its vendor, and one it does not know by its own name', () => {
  for (const [name, code] of [
    ['claude-ai', 'claude'],
    ['Claude Code', 'claude'],
    ['Anthropic/ClaudeAI', 'claude'],
    ['Duet', 'claude'],
    ['openai-mcp', 'chatgpt'],
    ['ChatGPT', 'chatgpt'],
    ['codex-mcp-client', 'chatgpt'],
    ['Gemini CLI', 'gemini'],
    ['Some New Assistant 2.0!', 'some-new-assistant-2-0'],
    ['  ', null],
    ['助理', null],
    [undefined, null],
  ] as const)
    expect(assistantOfName(name), String(name)).toBe(code);
});

it('reads the client from the envelope alone, and takes nothing that is no name', async () => {
  expect(clientIn(meta({ name: ' claude-ai ', version: '2' }))).toEqual({ name: 'claude-ai', version: '2' });
  expect(clientIn(meta({ name: 'x'.repeat(200) }))).toEqual({ name: 'x'.repeat(80), version: '' });
  for (const envelope of [null, undefined, 'claude', {}, meta(null), meta({}), meta({ name: 1 }), meta({ name: ' ' })])
    expect(clientIn(envelope)).toBeNull();

  const post = (body: string) => new Request('https://mcp.example.org/mcp', { method: 'POST', body });
  const call = { method: 'tools/call', params: { arguments: meta({ name: 'argument' }), _meta: meta(client('a')) } };
  expect(await clientOf(post(JSON.stringify(call)))).toEqual({ name: 'a', version: '1' });
  for (const body of ['', 'not json', 'null', '[]', '{"params":null}', '{"params":{"_meta":3}}'])
    expect(await clientOf(post(body)), body).toBeNull();
  expect(await clientOf(new Request('https://mcp.example.org/mcp'))).toBeNull();
});

it('keeps which client reached which connection, and writes a repeated call at most once an hour', () => {
  const store = new AssistantStore(createTestWorkStorage());
  store.seen('main', null, NOW);
  store.seen('main', client('助理'), NOW);
  expect(store.clients()).toEqual([]);
  store.seen('main', client('claude-ai'), NOW);
  store.seen('main', client('claude-ai'), NOW + SEEN_STEP_MS - 1);
  expect(store.clients()).toEqual([
    {
      assistant: 'claude',
      connection: 'main',
      client: 'claude-ai',
      version: '1',
      first_seen: '2026-12-22T18:00:00.000Z',
      last_seen: '2026-12-22T18:00:00.000Z',
    },
  ]);
  store.seen('main', client('claude-ai'), NOW + SEEN_STEP_MS);
  store.seen('ops_agent', client('claude-ai', '2'), NOW);
  expect(store.clients().map((row) => [row.connection, row.last_seen])).toEqual([
    ['main', '2026-12-22T19:00:00.000Z'],
    ['ops_agent', '2026-12-22T18:00:00.000Z'],
  ]);
  for (let index = 0; index < CLIENTS_MAX + 5; index++) store.seen('main', client(`c-${String(index)}`), NOW + index);
  expect(store.clients()).toHaveLength(CLIENTS_MAX);
});

it('holds nobody back until one assistant is in charge, then only one that is certainly another', () => {
  const store = new AssistantStore(createTestWorkStorage());
  expect(store.inCharge()).toBeNull();
  for (const who of [null, 'claude', 'chatgpt', 'new-one']) expect(store.mayRun(who)).toBe(true);

  expect(store.takeOver('claude', NOW)).toEqual({
    in_charge: { assistant: 'claude', since: '2026-12-22T18:00:00.000Z' },
    before: null,
    changed: true,
  });
  expect(store.takeOver('claude', NOW + 1)).toMatchObject({ changed: false, before: { assistant: 'claude' } });
  expect(store.mayRun('claude')).toBe(true);
  expect(store.mayRun('chatgpt')).toBe(false);
  // No name to go by, or one never heard of: a client that changed its name must not stop the owner's tasks.
  expect(store.mayRun(null)).toBe(true);
  expect(store.mayRun('new-one')).toBe(true);
});

it('stops only an assistant that is certainly not the owner of the task', () => {
  const store = new AssistantStore(createTestWorkStorage());
  expect(store.holdsBack(null, 'chatgpt')).toBe(false);
  expect(store.holdsBack('claude', 'claude')).toBe(false);
  expect(store.holdsBack('claude', 'chatgpt')).toBe(true);
  for (const who of [null, 'new-one']) expect(store.holdsBack('claude', who)).toBe(false);
  // One that was in charge before is known, whatever its name says.
  store.takeOver('new-one', NOW);
  expect(store.holdsBack('claude', 'new-one')).toBe(true);
});

it('hands over and back, with nothing left running twice', () => {
  const store = new AssistantStore(createTestWorkStorage());
  store.takeOver('claude', NOW);
  expect(store.takeOver('new-one', NOW + 1)).toMatchObject({ before: { assistant: 'claude' }, changed: true });
  expect([store.mayRun('claude'), store.mayRun('new-one')]).toEqual([false, true]);
  store.takeOver('claude', NOW + 2);
  expect(store.inCharge()).toEqual({ assistant: 'claude', since: '2026-12-22T18:00:00.002Z' });
  expect([store.mayRun('claude'), store.mayRun('new-one')]).toEqual([true, false]);
});

it('counts successful calls by UTC day and connection, without retaining input or reply data', async () => {
  const storage = createTestWorkStorage();
  const records = new AssistantStore(storage);
  const caller = (role: 'main' | 'ops_agent') =>
    createToolCaller('synthetic', (server) => {
      server.registerTool('test_count', { inputSchema: z.strictObject({ text: z.string() }) }, () => ({
        content: [{ type: 'text' as const, text: 'private reply' }],
      }));
      records.observe(server, role);
    });
  const main = caller('main');
  const args = { text: 'private argument' };
  const now = vi.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    await main('test_count', args);
    await main('test_count', args);
    await caller('ops_agent')('test_count', args);
    await main('test_count', {});
    await main('unknown', args);
    now.mockReturnValue(NOW + 24 * 60 * 60 * 1000);
    await main('test_count', args);
  } finally {
    now.mockRestore();
  }
  expect(storage.sql.exec('SELECT * FROM assistant_tool_counts ORDER BY day, connection').toArray()).toEqual([
    { day: '2026-12-22', connection: 'main', tool: 'test_count', calls: 2 },
    { day: '2026-12-22', connection: 'ops_agent', tool: 'test_count', calls: 1 },
    { day: '2026-12-23', connection: 'main', tool: 'test_count', calls: 1 },
  ]);
  // The counts can be read back since they began, for ninety days at most, the most called tool first.
  expect(records.calls(NOW)).toEqual({
    since: '2026-12-22',
    tools: [
      { connection: 'main', tool: 'test_count', calls: 3, last_day: '2026-12-23' },
      { connection: 'ops_agent', tool: 'test_count', calls: 1, last_day: '2026-12-22' },
    ],
  });
  expect(records.calls(NOW + 91 * 24 * 60 * 60 * 1000)).toEqual({
    since: '2026-12-23',
    tools: [{ connection: 'main', tool: 'test_count', calls: 1, last_day: '2026-12-23' }],
  });
  expect(new AssistantStore(createTestWorkStorage()).calls(NOW)).toEqual({ since: '2026-12-22', tools: [] });
});
