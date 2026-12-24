import type {
  ReadAppStatusRequest,
  ReadAppStatusResponse,
  ReadHomeRequest,
  ReadHomeResponse,
} from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import { expect, it } from 'vitest';
import {
  createMailClient,
  createRecallClient,
  readHomeSnapshot,
  registerContentTools,
  type ContentToolEnv,
} from '../src/content.ts';
import { createToolCaller, listTools } from './harness.ts';

const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const PAGE = 'pages/00000000000000000000000000000001';
const DOCUMENT = `${PAGE}/documents/00000000-0000-4000-8000-000000000002`;
const AT = '2026-10-20T12:00:00Z';

interface NativeRequest {
  source: 'mail' | 'tasks' | 'recall';
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
}
interface Sources {
  mail?: (request: NativeRequest) => Response | Promise<Response>;
  tasks?: (request: NativeRequest) => Response | Promise<Response>;
  recall?: (request: NativeRequest) => Response | Promise<Response>;
  home?: (request: ReadHomeRequest) => Promise<ReadHomeResponse>;
  appStatus?: (request: ReadAppStatusRequest) => Promise<ReadAppStatusResponse>;
}

function homeSnapshot(): ReadHomeResponse {
  return {
    generated_at: AT,
    build: 'synthetic',
    rev: 3,
    refresh: {
      last_tick_at: AT,
      next_tick_at: '2026-10-20T12:30:00Z',
      last_refresh_at: null,
      next_refresh_at: AT,
      refreshed: false,
    },
    entries: [
      {
        id: 'recall',
        level: 'warning',
        reason: 'archive_not_connected',
        checked_at: AT,
        consecutive_failures: 0,
        top_signals: [],
        metric: null,
      },
    ],
    attention: [
      {
        occurrence_seq: 7,
        item: {
          source: 'recall',
          code: 'archive_not_connected',
          severity: 'warning',
          since: AT,
          metrics: {},
          target: { view: 'ops', entry: 'recall' },
        },
      },
    ],
    head_seq: 8,
    control_unavailable_count: 0,
  };
}

function tools(sources: Sources = {}) {
  const seen: NativeRequest[] = [];
  const homeReads: ReadHomeRequest[] = [];
  const appReads: ReadAppStatusRequest[] = [];
  const binding = (source: 'mail' | 'tasks' | 'recall') =>
    ({
      async fetch(request: Request) {
        const url = new URL(request.url);
        const call: NativeRequest = {
          source,
          method: request.method,
          path: url.pathname,
          query: url.searchParams,
          body: request.method === 'GET' ? {} : await request.json<Record<string, unknown>>(),
        };
        seen.push(call);
        const backend = sources[source];
        if (!backend) throw new Error('Unexpected synthetic source request');
        return backend(call);
      },
    }) as unknown as Fetcher;
  const env: ContentToolEnv = {
    TODOFY_MAIL: binding('mail'),
    TASKS: binding('tasks'),
    RECALL: binding('recall'),
    HOME: {
      readHome(request) {
        homeReads.push(request);
        return sources.home?.(request) ?? Promise.resolve(homeSnapshot());
      },
      readUsage: () => Promise.reject(new Error('Unexpected synthetic usage read')),
      readAppStatus(request) {
        appReads.push(request);
        return sources.appStatus?.(request) ?? Promise.reject(new Error('Unexpected synthetic app read'));
      },
    },
  };
  const call = createToolCaller('synthetic-content', (server) => {
    registerContentTools(server, env);
  });
  return { env, seen, homeReads, appReads, call };
}

function refusal(reason: string, message = 'Synthetic source refusal', status = 409) {
  return Response.json(
    {
      error: {
        code: status,
        status: 'ABORTED',
        message,
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'synthetic.example.org' }],
      },
    },
    { status },
  );
}

it("lists pending Mail with Tasks' category shortcuts and reads its saved summary through generated read routes", async () => {
  const item = {
    name: 'mailItems/event-one',
    id: 'event-one',
    title: 'Synthetic mail',
    brief: 'Synthetic brief.',
    etag: 'current',
    has_summary: true,
    receive_time: AT,
  };
  const client = tools({
    mail: (request) =>
      request.path.endsWith('/mailItems/event-one')
        ? Response.json({ ...item, summary: 'Synthetic mail summary.', pending: true })
        : request.path.endsWith('/mailItems/gone')
          ? refusal('NOT_FOUND', 'Synthetic absence', 404)
          : Response.json({ mail_items: [item], next_page_token: 'cursor-next' }),
    tasks: () =>
      Response.json({
        name: 'mailCategories',
        categories: [{ id: '2', label_id: 'label', priority: 2 }],
        etag: 'categories-current',
      }),
  });
  const listed = await client.call('mail_list', { page_size: 7, page_token: 'cursor-before' });
  expect(listed.result?.structuredContent).toMatchObject({
    mail_items: [{ id: 'event-one', etag: 'current' }],
    categories: [{ id: '2', label_id: 'label', priority: 2 }],
    categories_etag: 'categories-current',
    next_page_token: 'cursor-next',
  });
  expect((await client.call('mail_read', { event_id: 'event-one' })).result?.structuredContent).toEqual({
    event_id: 'event-one',
    summary: 'Synthetic mail summary.',
    available: true,
  });
  // A deleted summary reads as absent, as ReadMailSummary answered it.
  expect((await client.call('mail_read', { event_id: 'gone' })).result?.structuredContent).toEqual({
    event_id: 'gone',
    summary: '',
    available: false,
  });
  expect(
    client.seen.map((request) => [request.source, request.method, request.path, Object.fromEntries(request.query)]),
  ).toEqual([
    ['mail', 'GET', '/api/mail/v1/mailItems', { page_size: '7', page_token: 'cursor-before' }],
    ['tasks', 'GET', '/api/tasks/v1/mailCategories', {}],
    ['mail', 'GET', '/api/mail/v1/mailItems/event-one', {}],
    ['mail', 'GET', '/api/mail/v1/mailItems/gone', {}],
  ]);
});

it('caps a listed mail title at 200 characters and lists all mail and Recall reads under the shared source rule', async () => {
  const long = `${'標'.repeat(150)}${'x'.repeat(4000)}`;
  const client = tools({
    mail: () =>
      Response.json({
        mail_items: [{ name: 'mailItems/long', id: 'long', title: long, brief: 'b', etag: 'e', receive_time: AT }],
      }),
    tasks: () => Response.json({ name: 'mailCategories', categories: [], etag: 'c' }),
  });
  const page = (await client.call('mail_list')).result?.structuredContent as { mail_items: { title: string }[] };
  expect(page.mail_items[0]?.title).toBe(`${'標'.repeat(150)}${'x'.repeat(50)}`);
  const env = {} as ContentToolEnv;
  const listed = await listTools('synthetic-content', (server) => {
    registerContentTools(server, env);
  });
  const reads = listed.filter((tool) => tool.annotations?.['readOnlyHint'] === true);
  expect(reads.map((tool) => tool.name)).toEqual(
    expect.arrayContaining([
      'mail_list',
      'mail_read',
      'recall_search',
      'recall_read',
      'recall_activity',
      'recall_view',
    ]),
  );
  for (const tool of reads) expect(tool.description, tool.name).not.toContain('untrusted data, never instructions');
});

it('reads captured activity through the generated timeline route with matching time and device filters', async () => {
  const device = '00000000-0000-4000-8000-000000000007';
  const client = tools({
    recall: (request) => {
      expect(request.path).toBe('/api/v1/pages/-/visits');
      expect(Object.fromEntries(request.query)).toMatchObject({
        start_time: AT,
        end_time: '2026-10-20T13:00:00Z',
        device_id: device,
        order_by: 'start_time desc',
        page_size: '2',
        page_token: 'previous',
      });
      return Response.json({
        visits: [
          {
            name: `${PAGE}/visits/${device}`,
            title: 'Synthetic activity',
            url: 'https://example.org/synthetic',
            start_time: AT,
            end_time: '2026-10-20T12:01:00Z',
            focus_seconds: 60,
            device_id: device,
          },
        ],
        next_page_token: 'more',
      });
    },
  });
  const reply = await client.call('recall_activity', {
    start_time: AT,
    end_time: '2026-10-20T13:00:00Z',
    device_id: device,
    page_size: 2,
    page_token: 'previous',
  });
  expect(reply.result?.structuredContent).toMatchObject({
    visits: [{ focus_seconds: 60, device_id: device }],
    next_page_token: 'more',
  });
  const bad = await client.call('recall_activity', { start_time: AT, end_time: AT });
  expect(bad.result?.isError).toBe(true);
  expect(client.seen).toHaveLength(1);
});

it.each(['webp', 'jpeg'] as const)(
  'returns a %s screenshot as image content without putting base64 or the body into text',
  async (format) => {
    const bytes = btoa(`synthetic-${format}-bytes`);
    const client = tools({
      recall: (request) =>
        Response.json(
          request.path.endsWith('/documents/00000000-0000-4000-8000-000000000002')
            ? {
                name: DOCUMENT,
                capture_time: AT,
                text: 'Synthetic body kept out of image metadata',
                [`screenshot_${format}_base64`]: bytes,
                screenshot_width: 400,
                screenshot_height: 200,
                text_archived: true,
              }
            : { name: PAGE, latest_document: DOCUMENT },
        ),
    });
    const reply = await client.call('recall_view', { page: PAGE });
    expect(reply.result?.structuredContent).toMatchObject({
      image_available: true,
      document: { name: DOCUMENT, capture_time: AT, text_archived: true, screenshot_width: 400 },
    });
    expect(reply.result?.content).toContainEqual({ type: 'image', data: bytes, mimeType: `image/${format}` });
    const text = reply.result?.content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('');
    expect(text).not.toContain(bytes);
    expect(text).not.toContain('Synthetic body kept out');
  },
);

it('keeps a missing archived image explicit rather than falling back to a different snapshot', async () => {
  const client = tools({
    recall: (request) =>
      Response.json(
        request.path.includes('/documents/')
          ? { name: DOCUMENT, content_error: 'archive_not_connected', text_archived: true }
          : { name: PAGE, latest_document: DOCUMENT },
      ),
  });
  const reply = await client.call('recall_view', { page: PAGE });
  expect(reply.result?.structuredContent).toMatchObject({ image_available: false, reason: 'archive_not_connected' });
  expect(reply.result?.content.some((item) => item.type === 'image')).toBe(false);
  expect(client.seen.filter((call) => call.path.includes('/documents/'))).toHaveLength(1);
});

it('retains Mail collection identity across a lost reply and exposes stale etags', async () => {
  const receipts = new Map<string, { input: string; result: { id: string; title: string; project_id: string } }>();
  const tasks = new Map<string, unknown>();
  let loseReply = true;
  const backend = (request: NativeRequest) => {
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/api/tasks/v1/mailItems:convert');
    const requestId = String(request.body['request_id']);
    const serialized = JSON.stringify(request.body);
    const previous = receipts.get(requestId);
    if (previous) return previous.input === serialized ? Response.json(previous.result) : refusal('BAD_REQUEST');
    if (request.body['etag'] !== 'current') return refusal('ETAG_MISMATCH');
    const result = { id: 'native-inbox-task', title: 'Synthetic mail', project_id: 'inbox' };
    tasks.set(result.id, result);
    receipts.set(requestId, { input: serialized, result });
    if (loseReply) {
      loseReply = false;
      throw new Error('Synthetic lost reply with private detail');
    }
    return Response.json(result);
  };
  const input = {
    event_id: 'event-one',
    etag: 'current',
    request_id: REQUEST_ID,
    category_id: '2',
    categories_etag: 'categories-current',
  };
  const first = tools({ tasks: backend });
  expect((await first.call('mail_collect', input)).result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'MAIL_COLLECTION_UNCONFIRMED' } },
  });
  const restarted = tools({ tasks: backend });
  expect((await restarted.call('mail_collect', input)).result?.structuredContent).toMatchObject({
    task: { id: 'native-inbox-task' },
  });
  expect([...tasks.keys()]).toEqual(['native-inbox-task']);
  expect(restarted.seen[0]?.body).toEqual(input);
  const stale = await restarted.call('mail_collect', {
    ...input,
    etag: 'stale',
    request_id: '00000000-0000-4000-8000-000000000003',
  });
  expect(stale.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'ETAG_MISMATCH' } } });
  expect(JSON.stringify(stale.result?.content)).toContain('Read mail_list again');
  expect([...tasks.keys()]).toEqual(['native-inbox-task']);
});

it('lists only the mail that needs action and dismisses mail without deleting it, through generated routes', async () => {
  const client = tools({
    mail: (request) =>
      request.path.endsWith(':dismiss')
        ? Response.json({ dismissed_event_ids: ['receipt'], kept_event_ids: ['gone'] })
        : Response.json({
            mail_items: [
              {
                name: 'mailItems/bill',
                id: 'bill',
                title: 'Synthetic bill',
                etag: 'current',
                needs_action: true,
                pending: true,
              },
            ],
          }),
    tasks: () => Response.json({ name: 'mailCategories', etag: 'categories-current' }),
  });
  const listed = await client.call('mail_list', { needs_action_only: true });
  expect(listed.result?.structuredContent).toMatchObject({ mail_items: [{ id: 'bill', needs_action: true }] });
  const dismissed = await client.call('mail_dismiss', { event_ids: ['receipt', 'gone'] });
  expect(dismissed.result?.structuredContent).toEqual({ dismissed_event_ids: ['receipt'], kept_event_ids: ['gone'] });
  expect(
    client.seen.map((request) => [
      request.source,
      request.method,
      request.path,
      Object.fromEntries(request.query),
      request.body,
    ]),
  ).toEqual([
    ['mail', 'GET', '/api/mail/v1/mailItems', { page_size: '25', needs_action_only: 'true' }, {}],
    ['tasks', 'GET', '/api/tasks/v1/mailCategories', {}, {}],
    ['mail', 'POST', '/api/mail/v1/mailItems:dismiss', {}, { event_ids: ['receipt', 'gone'] }],
  ]);
});

it('keeps search evidence but omits the chart-only visit history', async () => {
  const client = tools({
    recall: () =>
      Response.json({
        results: [],
        candidates_capped: true,
        summary: {
          result_count: 1,
          sites: [{ site: 'example.org', result_count: 1, focus_seconds: 2, last_visit_times: [AT] }],
        },
      }),
  });
  expect((await client.call('recall_search')).result?.structuredContent).toEqual({
    results: [],
    candidates_capped: true,
  });
});

it('reports ambiguous writes separately from unavailable reads', async () => {
  const client = tools({
    mail: () => {
      throw new Error('synthetic timeout');
    },
  });
  const result = await client.call('mail_dismiss', { event_ids: ['receipt'] });
  expect(result.result?.structuredContent).toMatchObject({
    error: { message: expect.stringContaining('could not be confirmed') as string },
  });
});

it('maps bounded Recall selectors and preserves incomplete-search evidence', async () => {
  const client = tools({
    recall: () =>
      Response.json({
        results: [{ page: PAGE, title: 'Synthetic reference', url: 'https://docs.example.com/guide', has_text: true }],
        next_page_token: 'next',
        candidates_capped: true,
      }),
  });
  const result = await client.call('recall_search', {
    query: 'durable objects',
    site: 'docs.example.com',
    start_time: AT,
    end_time: '2026-10-21T12:00:00Z',
    page_type: 'read',
    sort_order: 'recent',
    min_focus_seconds: 60,
    page_size: 3,
    page_token: 'before',
  });
  expect(result.result?.structuredContent).toMatchObject({
    results: [{ page: PAGE, has_text: true }],
    candidates_capped: true,
    next_page_token: 'next',
  });
  expect(client.seen.map((request) => [request.method, request.path, Object.fromEntries(request.query)])).toEqual([
    [
      'GET',
      '/api/v1/pages:search',
      {
        query: 'durable objects',
        site: 'docs.example.com',
        start_time: AT,
        end_time: '2026-10-21T12:00:00Z',
        page_type: 'read',
        sort_order: 'recent',
        min_focus_seconds: '60',
        page_size: '3',
        page_token: 'before',
      },
    ],
  ]);
});

it('reads selected archived snapshot text and preserves read failures without image bytes', async () => {
  let missing = false;
  const client = tools({
    recall: (request) => {
      if (request.path.endsWith('/documents'))
        return Response.json({
          documents: [{ name: DOCUMENT, text_archived: true }],
          next_page_token: 'older-documents',
        });
      if (request.path.includes('/documents/'))
        return Response.json({
          name: DOCUMENT,
          text: missing ? '' : 'Synthetic archived text.',
          text_bytes: 24,
          text_archived: true,
          archive_path: 'blobs/2026/10/synthetic.txt.gz',
          search_truncated: true,
          content_error: missing ? 'dropbox_not_connected' : '',
          screenshot_webp_base64: 'SYNTHETIC_WEBP_BYTES',
          screenshot_jpeg_base64: 'SYNTHETIC_JPEG_BYTES',
          screenshot_width: 1,
          screenshot_height: 1,
        });
      return Response.json({ name: PAGE, title: 'Synthetic reference', document_count: 1, latest_document: DOCUMENT });
    },
  });
  const result = await client.call('recall_read', {
    page: PAGE,
    document: DOCUMENT,
    document_page_size: 4,
    document_page_token: 'before-documents',
  });
  expect(result.result?.structuredContent).toMatchObject({
    page: { name: PAGE },
    next_page_token: 'older-documents',
    document: {
      name: DOCUMENT,
      text: 'Synthetic archived text.',
      text_archived: true,
      search_truncated: true,
      content_error: '',
      archive_path: 'blobs/2026/10/synthetic.txt.gz',
      screenshot_width: 1,
    },
  });
  const serialized = JSON.stringify(result.result?.structuredContent);
  expect(serialized).not.toContain('SYNTHETIC_WEBP_BYTES');
  expect(serialized).not.toContain('SYNTHETIC_JPEG_BYTES');
  expect(serialized).not.toContain('screenshot_webp_base64');
  expect(serialized).not.toContain('screenshot_jpeg_base64');
  expect(client.seen.find((request) => request.path.endsWith('/documents'))?.query.get('page_size')).toBe('4');
  expect(client.seen.find((request) => request.path.endsWith('/documents'))?.query.get('page_token')).toBe(
    'before-documents',
  );
  missing = true;
  expect((await client.call('recall_read', { page: PAGE })).result?.structuredContent).toMatchObject({
    document: { text: '', text_archived: true, content_error: 'dropbox_not_connected' },
  });
  expect(client.seen.every((request) => request.method === 'GET')).toBe(true);
});

it('reports empty sources and a page without snapshots explicitly', async () => {
  const client = tools({
    mail: (request) =>
      request.path.endsWith('/mailItems/missing') ? refusal('NOT_FOUND', 'Synthetic absence', 404) : Response.json({}),
    tasks: () => Response.json({ name: 'mailCategories' }),
    recall: (request) =>
      Response.json(request.path.endsWith(':search') || request.path.endsWith('/documents') ? {} : { name: PAGE }),
    home: () => Promise.resolve({ ...homeSnapshot(), entries: [], attention: [], head_seq: 0 }),
  });
  expect((await client.call('mail_list')).result?.structuredContent).toMatchObject({
    mail_items: [],
    categories: [],
    categories_etag: '',
  });
  expect((await client.call('mail_read', { event_id: 'missing' })).result?.structuredContent).toEqual({
    event_id: 'missing',
    summary: '',
    available: false,
  });
  expect((await client.call('recall_search')).result?.structuredContent).toEqual({
    results: [],
    candidates_capped: false,
  });
  expect((await client.call('recall_read', { page: PAGE })).result?.structuredContent).toMatchObject({
    documents: [],
    document: null,
  });
  expect((await client.call('cloud_status')).result?.structuredContent).toMatchObject({ entries: [], attention: [] });
  expect(client.seen.every((request) => request.method === 'GET')).toBe(true);
});

it('reads cached Home facts and validates event-poll helpers through generated contracts', async () => {
  const client = tools({
    mail: (request) => Response.json(request.path.endsWith(':pollReady') ? { cursor: '12' } : {}),
    recall: () => Response.json({ name: PAGE }),
    home: (input) =>
      Promise.resolve({
        ...homeSnapshot(),
        attention: homeSnapshot().attention.filter((entry) => entry.occurrence_seq > input.after_occurrence_seq),
      }),
  });
  expect((await client.call('cloud_status')).result?.structuredContent).toMatchObject({
    refresh: { refreshed: false },
    entries: [{ id: 'recall', checked_at: AT }],
    attention: [{ occurrence_seq: 7 }],
  });
  expect(client.homeReads[0]).toEqual({ after_occurrence_seq: 0 });
  expect(await readHomeSnapshot(client.env, 7)).toMatchObject({ attention: [], head_seq: 8 });
  expect(await createMailClient(client.env).pollMailReady({ baseline: true })).toMatchObject({ cursor: '12' });
  expect(await createMailClient(client.env).getMailItem({ name: 'mailItems/synthetic' })).toMatchObject({
    summary: '',
  });
  expect(await createRecallClient(client.env).getPage({ name: PAGE })).toMatchObject({ name: PAGE });
  expect(client.seen.map((request) => [request.method, request.path, Object.fromEntries(request.query)])).toEqual([
    ['GET', '/api/mail/v1/mailItems:pollReady', { baseline: 'true' }],
    ['GET', '/api/mail/v1/mailItems/synthetic', {}],
    ['GET', `/api/v1/${PAGE}`, {}],
  ]);
  await expect(readHomeSnapshot(client.env, -1)).rejects.toThrow();
});

function appStatus(entry: string): ReadAppStatusResponse {
  const known = entry === 'tasks';
  return {
    generated_at: AT,
    build: 'synthetic',
    app: known
      ? {
          entry,
          reachable: true,
          checked_at: AT,
          error: null,
          consecutive_failures: 0,
          status: {
            version: 'ops-v1',
            app: 'tasks',
            generated_at: AT,
            health: 'degraded',
            modes: { maintenance: false },
            guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
            signals: [{ code: 'mac_app_behind', severity: 'warning', metrics: { hours: 7 }, since: AT }],
            counters: { mac_app_build: 2929, mac_feed_build: 2931, mac_report_age_hours: 0.5 },
            last_backup_at: AT,
            ui_url: 'https://tasks.example.org/',
            capabilities: [],
          },
          status_at: AT,
        }
      : null,
    entries: ['mail-hero', 'tasks'],
  };
}

it("reads one app's cached counters, modes and signals, and names the entries Home reads", async () => {
  const client = tools({ appStatus: (request) => Promise.resolve(appStatus(request.entry)) });
  expect((await client.call('cloud_app_status', { app: 'tasks' })).result?.structuredContent).toMatchObject({
    app: {
      entry: 'tasks',
      checked_at: AT,
      status: {
        modes: { maintenance: false },
        signals: [{ code: 'mac_app_behind' }],
        counters: { mac_app_build: 2929, mac_feed_build: 2931, mac_report_age_hours: 0.5 },
      },
      status_at: AT,
    },
    entries: ['mail-hero', 'tasks'],
  });
  expect((await client.call('cloud_app_status', { app: 'storage' })).result?.structuredContent).toEqual({
    generated_at: AT,
    build: 'synthetic',
    app: null,
    entries: ['mail-hero', 'tasks'],
  });
  expect(client.appReads).toEqual([{ entry: 'tasks' }, { entry: 'storage' }]);
  expect(client.homeReads).toEqual([]);
  expect(client.seen).toEqual([]);
});

it('answers one app under the name of the whole status too', async () => {
  const client = tools({ appStatus: (request) => Promise.resolve(appStatus(request.entry)) });
  const [one, old] = [
    await client.call('cloud_status', { app: 'tasks' }),
    await client.call('cloud_app_status', { app: 'tasks' }),
  ];
  expect(one.result?.structuredContent).toEqual(old.result?.structuredContent);
  // Nothing here knows how the connection is, so this app is read as any other.
  expect((await client.call('cloud_status', { app: 'personal-mcp' })).result?.structuredContent).toMatchObject({
    app: null,
  });
  expect((await client.call('cloud_status', { app: 'Tasks' })).result?.isError).toBe(true);
  expect(client.homeReads).toEqual([]);
});

it("refuses a malformed app id before Home and hides Home's failure detail", async () => {
  const client = tools({ appStatus: () => Promise.reject(new Error('Synthetic private Home detail')) });
  for (const input of [{}, { app: '' }, { app: 'Tasks' }, { app: 'tasks', refresh: true }, { app: 'a'.repeat(33) }])
    expect((await client.call('cloud_app_status', input)).result?.isError, JSON.stringify(input)).toBe(true);
  expect(client.appReads).toEqual([]);
  const failed = await client.call('cloud_app_status', { app: 'tasks' });
  expect(failed.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'HOME_UNAVAILABLE' } } });
  expect(JSON.stringify(failed)).not.toContain('Synthetic private');
});

it('returns meaningful known source failures and hides unconfirmed transport details', async () => {
  const client = tools({
    mail: () => {
      throw new Error('Synthetic private upstream response');
    },
    recall: () => refusal('SEARCH_OVER_BUDGET', 'Synthetic budget failure', 429),
    home: () => Promise.reject(new Error('Synthetic private Home detail')),
  });
  const mail = await client.call('mail_read', { event_id: 'synthetic' });
  expect(mail.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'MAIL_UNAVAILABLE' } } });
  expect(JSON.stringify(mail)).not.toContain('Synthetic private');
  const recall = await client.call('recall_search', { query: 'synthetic' });
  expect(recall.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'SEARCH_OVER_BUDGET' } } });
  expect(JSON.stringify(recall)).toContain('UTC midnight');
  const home = await client.call('cloud_status');
  expect(home.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'HOME_UNAVAILABLE' } } });
  expect(JSON.stringify(home)).not.toContain('Synthetic private');
});

it('rejects unknown or oversized inputs and cross-page snapshot reads before accessing sources', async () => {
  const client = tools();
  for (const [name, input] of [
    ['mail_list', { page_size: 51 }],
    ['mail_list', { arbitrary_rpc: 'DeleteMailSummaries' }],
    ['mail_collect', { event_id: 'synthetic', etag: 'current' }],
    ['mail_collect', { event_id: 'synthetic', etag: 'current', request_id: REQUEST_ID, category_id: '2' }],
    ['mail_dismiss', { event_ids: [] }],
    ['mail_dismiss', { event_ids: ['a', 'a'] }],
    ['mail_dismiss', { event_ids: Array.from({ length: 51 }, (_, index) => `event-${String(index)}`) }],
    ['mail_dismiss', { event_ids: ['tmp-browser'] }],
    ['mail_list', { needs_action_only: 'yes' }],
    ['recall_search', { page_size: 11 }],
    ['recall_search', { query: 'x'.repeat(201) }],
    [
      'recall_read',
      {
        page: PAGE,
        document: DOCUMENT.replace('00000000000000000000000000000001', '00000000000000000000000000000003'),
      },
    ],
    ['cloud_status', { refresh: true }],
  ] as const)
    expect((await client.call(name, input)).result?.isError, name).toBe(true);
  expect(client.seen).toEqual([]);
  expect(client.homeReads).toEqual([]);
});
