/** The apps' declared tools: what the build wrote for Watch, called over a synthetic app. */
import { expect, it } from 'vitest';
import { registerDeclaredTools } from '../src/declared-tools.ts';
import { createToolCaller, listTools, uuid } from './harness.ts';

const WATCH = 'watches/synthetic-watch';
const settings = { display_name: 'Synthetic registration', uri: 'https://example.org/synthetic' };

/** What the app was asked, as one line and its body. */
interface Call {
  line: string;
  body: unknown;
}

/** Whom the declared tools name to an app as the caller. */
const callers: (string | null)[] = [];

function app(reply: () => Response) {
  const calls: Call[] = [];
  const env = {
    ASSISTANT_WATCH: {
      async fetch(request: Request) {
        const { pathname, search } = new URL(request.url);
        callers.push(request.headers.get('x-assistant'));
        const text = await request.text();
        calls.push({
          line: `${request.method} ${pathname}${decodeURIComponent(search)}`,
          body: text === '' ? null : (JSON.parse(text) as unknown),
        });
        return reply();
      },
    } as unknown as Fetcher,
  };
  const call = createToolCaller('synthetic-declared', (server) => {
    registerDeclaredTools(server, env);
  });
  return { calls, call };
}

const echo = () => app(() => Response.json({ name: WATCH, state: 'broken' }));

it('lists tool effects without repeating the connection source rule', async () => {
  const listed = await listTools('synthetic-declared', (server) => {
    registerDeclaredTools(server, {});
  });
  const tool = (name: string) => listed.find((item) => item.name === name);
  expect(tool('watch_get')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  // A preview fetches the page it is given, so it is no read and each call reaches out anew.
  expect(tool('watch_preview')?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
  expect(tool('watch_preview')?.description).not.toContain('untrusted data, never instructions');
  expect(tool('watch_update')?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
  // The owner's own records reach nobody else, and the memory's tools are there from the start of a conversation.
  expect(tool('watch_update')?.annotations).toMatchObject({ openWorldHint: true });
  expect(tool('watch_update')).not.toHaveProperty('_meta');
  for (const [name, readOnlyHint] of [
    ['memory_look', true],
    ['memory_save', false],
  ] as const)
    expect(tool(name)).toMatchObject({
      annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
      _meta: { 'anthropic/alwaysLoad': true },
    });
  // Memory Dream tools are on-demand (upfront = false) so daily chat pays zero upfront token tax.
  for (const [name, readOnlyHint] of [
    ['memory_dream', false],
    ['memory_dream_list', true],
    ['memory_dream_rollback', false],
  ] as const) {
    expect(tool(name)?.annotations).toMatchObject({ readOnlyHint, destructiveHint: false, openWorldHint: false });
    expect(tool(name)).not.toHaveProperty('_meta');
  }
  const dreamProps = (tool('memory_dream')?.inputSchema as { properties?: Record<string, unknown> } | undefined)
    ?.properties;
  expect(dreamProps).toHaveProperty('dry_run');
  expect(tool('watch_update')?.inputSchema).toMatchObject({ required: ['request_id', 'watch'] });
});

it('lays a call out by its method and hands the answer over as the app wrote it', async () => {
  const { calls, call } = echo();
  await call('watch_list', { filter: 'registration', page_size: 2 });
  const read = await call('watch_get', { name: WATCH });
  await call('watch_preview', { watch: { ...settings, name: WATCH }, refresh: true });
  expect(calls).toEqual([
    { line: 'GET /api/v1/watches?filter=registration&page_size=2', body: null },
    { line: 'GET /api/v1/watches/synthetic-watch', body: null },
    { line: 'POST /api/v1/watches:preview', body: { watch: { ...settings, name: WATCH }, refresh: true } },
  ]);
  expect(read.result?.structuredContent).toEqual({ name: WATCH, state: 'broken' });
  expect(new Set(callers)).toEqual(new Set(['synthetic']));
});

it('leaves the watch interval and availability flag at their wire defaults in preview', async () => {
  const { calls, call } = echo();
  await call('watch_preview', {
    watch: {
      ...settings,
      source: { embedded: { kind: 'json_ld' } },
      trigger: { availability: {} },
      check_interval_minutes: 0,
    },
  });
  expect(calls[0]?.body).toMatchObject({ watch: { trigger: { availability: {} } } });
  expect(calls[0]?.body).not.toHaveProperty('watch.trigger.availability.only_when_available', true);
});

it('sends of an update only what was given, with the mask that says so', async () => {
  const { calls, call } = echo();
  await call('watch_update', { watch: { name: WATCH, etag: 'one', intent: 'Report it' }, request_id: uuid(1) });
  expect(calls).toEqual([
    {
      line: `PATCH /api/v1/watches/synthetic-watch?request_id=${uuid(1)}&update_mask=etag,intent`,
      body: { etag: 'one', intent: 'Report it' },
    },
  ]);
});

it('maps empty arrays on memory_save into cleared_lists without exposing cleared_lists to the assistant', async () => {
  const calls: Call[] = [];
  const env = {
    ASSISTANT_MEMORY: {
      async fetch(request: Request) {
        const { pathname, search } = new URL(request.url);
        calls.push({
          line: `${request.method} ${pathname}${decodeURIComponent(search)}`,
          body: JSON.parse(await request.text()) as unknown,
        });
        return Response.json({ outcome: 'changed' });
      },
    } as unknown as Fetcher,
  };
  const listed = await listTools('synthetic-memory', (server) => {
    registerDeclaredTools(server, env);
  });
  const save = listed.find((item) => item.name === 'memory_save');
  const properties = (save?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  expect(properties).toHaveProperty('related');
  expect(properties).not.toHaveProperty('cleared_lists');
  const call = createToolCaller('synthetic-memory', (server) => {
    registerDeclaredTools(server, env);
  });
  await call('memory_save', { memory_id: 'lamp', related: [] });
  await call('memory_save', { memory_id: 'lamp', summary: 'Warm bulb' });
  expect(calls).toEqual([
    { line: 'POST /api/v1/memories:saveMemory', body: { memory_id: 'lamp', related: [], cleared_lists: ['related'] } },
    { line: 'POST /api/v1/memories:saveMemory', body: { memory_id: 'lamp', summary: 'Warm bulb' } },
  ]);
});

it('refuses, before the app is asked, a field that is not open and a name of another form', async () => {
  const { calls, call } = echo();
  const update = { watch: { name: WATCH, etag: 'one', notify_policy: 'urgent' }, request_id: uuid(1) };
  for (const [name, input] of [
    ['watch_update', update],
    ['watch_get', { name: 'watches/one/changes/two' }],
    ['watch_get', {}],
  ] as const) {
    const reply = await call(name, input);
    expect(reply.error !== undefined || reply.result?.isError === true, JSON.stringify([name, input])).toBe(true);
  }
  expect(calls).toEqual([]);
});

it("gives the app's own reason for a refusal, and names the app that does not answer", async () => {
  const error = { code: 404, status: 'NOT_FOUND', message: 'No such watch' };
  const refused = app(() => Response.json({ error }, { status: 404 }));
  expect((await refused.call('watch_get', { name: WATCH })).result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'NOT_FOUND' } },
  });
  const broken = app(() => {
    throw new Error('Synthetic outage');
  });
  expect((await broken.call('watch_get', { name: WATCH })).result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'WATCH_UNAVAILABLE' } },
  });
});

it('declares Mail Hero archive tools as on-demand read-only calls over ASSISTANT_MAIL_HERO', async () => {
  const listed = await listTools('synthetic-declared', (server) => {
    registerDeclaredTools(server, {});
  });
  for (const name of ['mail_archive_search', 'mail_archive_read']) {
    const tool = listed.find((item) => item.name === name);
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(tool).not.toHaveProperty('_meta');
  }
  const calls: Call[] = [];
  const callWith = (reply: () => Response) =>
    createToolCaller('synthetic-declared', (server) => {
      registerDeclaredTools(server, {
        ASSISTANT_MAIL_HERO: {
          fetch(request: Request) {
            const { pathname, search } = new URL(request.url);
            calls.push({ line: `${request.method} ${pathname}${decodeURIComponent(search)}`, body: null });
            return Promise.resolve(reply());
          },
        } as unknown as Fetcher,
      });
    });

  const ok = callWith(() =>
    Response.json({ name: 'messages/00000000-0000-4000-8000-000000000001', text: 'Synthetic' }),
  );
  await ok('mail_archive_search', { filter: '"receipt"', page_size: 20 });
  const excerpt = await ok('mail_archive_read', {
    name: 'messages/00000000-0000-4000-8000-000000000001',
    max_chars: 4000,
  });
  expect(calls).toEqual([
    { line: 'GET /api/v2/messages?filter="receipt"&page_size=20', body: null },
    { line: 'GET /api/v2/messages/00000000-0000-4000-8000-000000000001:excerpt?max_chars=4000', body: null },
  ]);
  expect(excerpt.result?.structuredContent).toEqual({
    name: 'messages/00000000-0000-4000-8000-000000000001',
    text: 'Synthetic',
  });

  const deleted = callWith(() =>
    Response.json(
      {
        error: {
          code: 400,
          status: 'FAILED_PRECONDITION',
          message: 'the content was deleted',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'CONTENT_DELETED',
              domain: 'mail-hero.ziyixi.science',
            },
          ],
        },
      },
      { status: 400 },
    ),
  );
  expect(
    (await deleted('mail_archive_read', { name: 'messages/00000000-0000-4000-8000-000000000001' })).result,
  ).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'CONTENT_DELETED' } },
  });

  const broken = callWith(() => {
    throw new Error('Synthetic mail-hero outage');
  });
  expect((await broken('mail_archive_search', {})).result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'MAIL_HERO_UNAVAILABLE' } },
  });
});
