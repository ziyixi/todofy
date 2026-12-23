/** The request traces: the archived days and their index come back, and the last days answer at once again. */
import type * as wire from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { expect } from 'vitest';
import { statusOf, taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

/** The token the exporters have in the tests' own launch. */
const TOKEN = 'a-synthetic-token-of-the-exporters';
const WORK = 'invented-mail-1';
const SERVICES = ['mail-hero', 'todofy-gateway', 'tasks'];

interface Span {
  readonly trace: number;
  readonly id: number;
  readonly parent?: number;
  readonly failed?: boolean;
  readonly attributes?: Readonly<Record<string, string>>;
}
const hex = (value: number, digits: number): string => value.toString(16).padStart(digits, '0');
const values = (record: Readonly<Record<string, string>>) =>
  Object.entries(record).map(([key, stringValue]) => ({ key, value: { stringValue } }));

/** One export of a service, as the platform sends it. */
async function send(account: Cloud, service: string, spans: readonly Span[]): Promise<void> {
  const start = account.now - 5000;
  const body = {
    resourceSpans: [
      {
        resource: { attributes: values({ 'service.name': service }) },
        scopeSpans: [
          {
            scope: { name: 'runtime' },
            spans: spans.map(({ trace, id, parent, failed, attributes = {} }) => ({
              traceId: hex(trace, 32),
              spanId: hex(id, 16),
              ...(parent === undefined ? {} : { parentSpanId: hex(parent, 16) }),
              name: 'fetch',
              startTimeUnixNano: `${String(start + id)}000000`,
              endTimeUnixNano: `${String(start + id * 40)}000000`,
              attributes: values(attributes),
              ...(failed === true ? { status: { code: 2 } } : {}),
            })),
          },
        ],
      },
    ],
  };
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  const answer = await account.fetch('traces', '/v1/traces', { method: 'POST', headers, body: JSON.stringify(body) });
  expect(answer.status).toBe(200);
}

const ask = async <T>(account: Cloud, method: string, input: object): Promise<T> =>
  (await account.call({ worker: 'traces', entrypoint: 'TracesApi' }, method, input)) as T;
const requests = async (account: Cloud) => (await ask<wire.ListRequestsResponse>(account, 'listRequests', {})).requests;
/** The piece of work the first trace belongs to, with what the other services did for it. */
const steps = async (account: Cloud) =>
  (await ask<wire.GetWorkResponse>(account, 'getWork', { trace_id: hex(1, 32) })).steps;

let before = 0;

export const traces: AppRebuild = {
  name: 'traces',
  namespace: 'traces-copies',
  async fill(account) {
    const step = { 'todofy.step': 'mail.deliver', 'todofy.work': WORK };
    for (const [index, service] of SERVICES.entries()) {
      const trace = index + 1;
      await send(account, service, [
        { trace, id: 1 },
        { trace, id: 2, parent: 1, attributes: step },
        { trace, id: 3, parent: 1, failed: index === 1 },
      ]);
    }
    await taken(account, async () => expect(await requests(account)).not.toHaveLength(0));
    before = (await requests(account)).length;
  },
  // The apps of the new account are at work from its first minute.
  early: (account) => send(account, 'links', [{ trace: 90, id: 1 }]),
  restored: async (account) => {
    const { modes, counters } = await statusOf(account, 'traces');
    return modes['maintenance'] === false && (counters['archived_days'] ?? 0) > 0;
  },
  async works(account) {
    // Those from before the loss, and what the new account did meanwhile.
    expect(await requests(account)).toHaveLength(before + 1);
    expect(await steps(account)).toHaveLength(SERVICES.length);
    await send(account, 'watch', [{ trace: 91, id: 1 }]);
    expect(await requests(account)).toHaveLength(before + 2);
  },
  lost: {
    'TracesState kv:received_at': 'when the last export came: the new account has its own',
  },
};
