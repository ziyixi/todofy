/** What a mocked binding does with an action: a method of an entrypoint can reject, `fetch` can answer an error. */
import { expect, it } from 'vitest';
import { TaskInboxService } from '@ziyixi/proto/tasks/inbox/v1/task_inbox_pb';
import { fail, garbage, replyError, replyHttp } from '../src/actions.ts';
import { BindingMocks } from '../src/binding-mock.ts';
import { HttpFake } from '../src/http-fake.ts';
import { expectCall, Mocks } from '../src/mock.ts';

const host = { mocks: new Mocks(), crash: () => Promise.resolve() };

it('rejects the call of a method for replyError, with the reason our entrypoints reject with', async () => {
  const bindings = new BindingMocks({ BACKUP_COPIES: 'service' }, new Map(), host);
  expectCall(bindings.get('BACKUP_COPIES'), { method: 'create' })
    .willOnce(fail('REVISION_CONFLICT'))
    .willOnce(replyError('ABORTED', 'REVISION_CONFLICT'));
  const call = { binding: 'BACKUP_COPIES', method: 'create', args: ['key'] };
  for (const id of ['1', '2'])
    expect(await bindings.decide({ ...call, id })).toEqual({ do: 'fail', message: 'REVISION_CONFLICT' });
});

it('rejects an rpc of a proto service that is called through a binding', async () => {
  const tasks = new HttpFake('tasks', host);
  const { createInboxTask } = tasks.service(TaskInboxService);
  const bindings = new BindingMocks({ TASKS: 'service' }, new Map([['TASKS', tasks]]), host);
  expectCall(createInboxTask).willOnce(replyError('UNAVAILABLE'));
  const args = [{ request_id: crypto.randomUUID(), title: 'Water the plants' }];
  const answer = await bindings.decide({ binding: 'TASKS', method: 'createInboxTask', args, id: '1' });
  expect(answer).toEqual({ do: 'fail', message: 'UNAVAILABLE' });
});

it('refuses an HTTP answer for a method, and gives fetch its status', async () => {
  const bindings = new BindingMocks({ SHELL: 'service' }, new Map(), host);
  expectCall(bindings.get('SHELL'), { method: 'list' }).willOnce(replyHttp(503)).willOnce(garbage());
  for (const id of ['1', '2'])
    await expect(bindings.decide({ binding: 'SHELL', method: 'list', args: [], id })).rejects.toThrow(/over HTTP/u);
  expectCall(bindings.get('SHELL'), { method: 'fetch' })
    .willOnce(replyError('PERMISSION_DENIED'))
    .willOnce(replyHttp(204));
  const http = { method: 'GET', url: 'https://shell.example.com/', headers: {}, body: '' } as const;
  const fetched = { binding: 'SHELL', method: 'fetch', args: [], http };
  expect(await bindings.decide({ ...fetched, id: '3' })).toMatchObject({ do: 'http', status: 403 });
  expect(await bindings.decide({ ...fetched, id: '4' })).toMatchObject({ do: 'http', status: 204 });
});
