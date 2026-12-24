/** The assistant's records: work, the schedule registry, the inbox and the private apps' notices. */
import { expect } from 'vitest';
import { taken, statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';
import type { Service } from '../src/outside.ts';

const CALLBACK = 'https://receiver.example.org';
const VERSION = '2026-07-28';
const STORE = { worker: 'personal-mcp', object: 'owner' };
const WORK = '00000000-0000-4000-8000-000000000301';
const BUSY_TIMES = 'busy-times.json';

/** Every event the assistant's callback took, by its ID. */
const received: string[] = [];
const receiver: Record<string, Service> = {
  [CALLBACK]: async (request) => {
    const event = (await request.json()) as { type?: string; challenge?: string; eventId?: string };
    if (event.type === 'verification') return Response.json({ challenge: event.challenge });
    received.push(event.eventId ?? '');
    return new Response(null, { status: 204 });
  },
};

/** One MCP call, as an assistant sends it. */
async function call(account: Cloud, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const answer = await account.fetch('personal-mcp', '/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': VERSION,
      'mcp-method': method,
      ...(typeof params['name'] === 'string' && { 'mcp-name': params['name'] }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': VERSION,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'synthetic-assistant', version: '1.0.0' },
        },
      },
    }),
  });
  const { result } = (await answer.json()) as { result?: Record<string, unknown>; error?: unknown };
  if (result === undefined) throw new Error(`Rejected synthetic call ${method} (${answer.status})`);
  return result;
}

async function tool<T = Record<string, unknown>>(account: Cloud, name: string, args: object = {}): Promise<T> {
  const { structuredContent, isError } = await call(account, 'tools/call', { name, arguments: args });
  if (isError === true) throw new Error(`Refused synthetic tool ${name}`);
  return structuredContent as T;
}

const subscribe = (account: Cloud, name: string) =>
  call(account, 'events/subscribe', {
    name,
    arguments: {},
    delivery: { mode: 'webhook', url: `${CALLBACK}/callback`, secret: `whsec_${btoa('s'.repeat(32))}` },
    ttlMs: null,
    cursor: null,
  });

const work = (id: string, title: string) => ({
  request_id: id,
  title,
  goal: 'Keep a goal over the end of an account',
  next_action: 'Lose the account',
  scope: 'Invented only',
  completion_criteria: 'The drill passes',
  links: [{ type: 'codex', ref: 'codex://threads/synthetic' }],
});

async function works(account: Cloud): Promise<void> {
  await tool(account, 'work_create', work(WORK, '合成：重建演练'));
  await tool(account, 'work_create', work(crypto.randomUUID(), 'A finished one'));
  const saved = await tool<{ work: { etag: string } }>(account, 'work_checkpoint', {
    work_id: WORK,
    request_id: crypto.randomUUID(),
    etag: '1',
    changes: { checkpoint: 'Synthetic checkpoint 汉字 “quoted”' },
    entry: { kind: 'decision', summary: 'Rebuild first, ask later' },
  });
  expect(saved).toBeDefined();
  await tool(account, 'work_report', {
    work_id: WORK,
    report_id: 'synthetic-report',
    kind: 'question',
    summary: 'Which copy is the newest?',
    source: { type: 'codex', ref: 'codex://threads/synthetic' },
  });
}

/** The current registry, instructions, work evidence and feedback. */
async function assistant(account: Cloud): Promise<void> {
  await tool(account, 'schedule_set', {
    task: 'morning-brief',
    channel: 'reading',
    name: '晨报',
    cron: 'CRON_TZ=Asia/Tokyo 0 8 * * *',
  });
  await tool(account, 'schedule_set', { task: 'hourly-look', name: 'Hourly look', cron: 'CRON_TZ=UTC 7 * * * *' });
  await tool(account, 'schedule_slots_set', { channel: 'reading', times: ['07:30', '19:00'] });
  await tool(account, 'schedule_text_set', { task: 'morning-brief', text: '读昨天的记录，说三句。' });
  await tool(account, 'assistant_take_over', { all: true });
  await tool(account, 'schedule_start', { task: 'hourly-look' });
  await tool(account, 'schedule_finish', { task: 'hourly-look', outcome: 'failed', code: 'source_unavailable' });
  for (const title of ['A suggestion', 'A second one'])
    await tool(account, 'inbox_add', { kind: 'suggestion', source: 'synthetic_run', title, detail: 'Its detail' });
  const day = new Date(account.now).toISOString().slice(0, 10);
  await tool(account, 'run_report', { run: 'weekly_upkeep', day, summary: 'Nothing to change.' });
  await tool(account, 'newsletter_feedback_add', {
    request_id: crypto.randomUUID(),
    kind: 'more',
    text: 'More about rebuilds',
  });
}

/** What other Workers of the account write: an edition of the newsletter, and a private app's notice. */
async function neighbours(account: Cloud): Promise<void> {
  const updated = new Date(account.now).toISOString();
  await account.call(STORE, 'putNewsletterEdition', {
    issue_date: updated.slice(0, 10),
    title: '合成日报',
    items: [{ heading: 'A headline', line: 'Its line' }],
    sent_at: updated,
  });
  await account.call(STORE, 'syncPrivateAction', 'private-app', {
    notice: {
      notice_id: 'notice-1',
      due: true,
      status_label: 'due',
      title: 'An invented notice',
      summary: 'Nothing real',
      items: [{ title: 'One line' }],
      updated_at: updated,
    },
  });
}

/** The events the callback should have had: one per question and one per test, never one of them twice. */
const once = () => {
  expect(received).toHaveLength(new Set(received).size);
};

export const personalMcp: AppRebuild = {
  name: 'personal-mcp',
  lost: {
    'SubscriptionStore subscriptions': 'no callback address or signing key is carried to the new account',
    'SubscriptionStore event_sources': 'the restore marks each source to take a new baseline',
    'SubscriptionStore deliveries': 'deliveries belong to the old subscriptions and must never replay',
    'SubscriptionStore delivery_totals': "built by triggers over this account's deliveries",
    'SubscriptionStore work': 'the restore advances each etag so an old edit cannot match',
    'SubscriptionStore scheduled_tasks': 'settling due times advances the schedule cursors',
    'SubscriptionStore assistant_clients': 'connection observations are never backed up',
    'SubscriptionStore assistant_tool_counts': 'tool usage starts anew for the assistant in this account',
    'SubscriptionStore kv:last_tool_at': 'the assistant read its work and schedules on the new account',
    'SubscriptionStore kv:own_restore_drill': 'monthly scratch checks belong to the account that ran them',
    BACKUPS: { why: 'the times that releases keep clear of are written again', rows: ({ key }) => key === BUSY_TIMES },
  },
  namespace: 'personal-mcp-copies',
  outside: receiver,
  async fill(account) {
    await taken(account, () => tool(account, 'work_list', { state: 'all' }));
    for (const name of ['personal_cloud.test', 'task.changed', 'work.attention']) await subscribe(account, name);
    await works(account);
    await assistant(account);
    await neighbours(account);
    await tool(account, 'send_test_event', { request_id: crypto.randomUUID() });
  },
  restored: async (account) => {
    const { modes } = await statusOf(account, 'personal-mcp');
    if (modes['maintenance'] !== false) return false;
    const { works: all } = await tool<{ works: unknown[] }>(account, 'work_list', { state: 'all' });
    return all.length === 2;
  },
  works: async (account) => {
    const { work: saved } = await tool<{ work: { etag: string; checkpoint: string } }>(account, 'work_get', {
      work_id: WORK,
    });
    expect(saved.checkpoint).toContain('汉字');
    expect(await account.call(STORE, 'readScheduleText', 'morning-brief')).toEqual({
      task: 'morning-brief',
      text: '读昨天的记录，说三句。',
    });
    expect(await tool(account, 'schedule_list', {})).toMatchObject({
      slots: [{ channel: 'reading', times: ['07:30', '19:00'] }],
    });
    const schedules = await account.call(STORE, 'readSchedules');
    expect(schedules).toMatchObject({
      tasks: expect.arrayContaining([expect.objectContaining({ task: 'morning-brief', channel: 'reading' })]),
    });
  },
  afterSnapshot: async (account) => {
    const listed = async () => (await account.files('personal-mcp', 'BACKUPS')).some(({ key }) => key === BUSY_TIMES);
    await account.until('the list of busy times', listed, 5000);
    const { work: saved } = await tool<{ work: { etag: string } }>(account, 'work_get', { work_id: WORK });
    await tool(account, 'work_checkpoint', {
      work_id: WORK,
      request_id: crypto.randomUUID(),
      etag: saved.etag,
      changes: { checkpoint: 'Goes on after the rebuild' },
    });
    // The assistant subscribes again; nothing the old account sent comes a second time.
    const before = received.length;
    await subscribe(account, 'personal_cloud.test');
    const { result } = await tool<{ result: { event_id: string; queued: number } }>(account, 'send_test_event', {
      request_id: crypto.randomUUID(),
    });
    expect(result.queued).toBe(1);
    await account.until('the new test callback', () => received.includes(result.event_id), 5000);
    expect(received.slice(before)).toEqual([result.event_id]);
    once();
  },
};
