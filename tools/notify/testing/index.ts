/**
 * Tasks' TaskInbox (proto/tasks/inbox/v1) as the fault tests of an app that sends reminders see it, and the tests every
 * such app passes.
 *
 *   import { reminderFaults } from '@ziyixi/service-test/notify';
 *   reminderFaults('/api/v1/things', async (service) => { … });
 */
import { TaskInboxService, type CreateInboxTaskRequest } from '@ziyixi/proto/tasks/inbox/v1/task_inbox_pb';
import {
  act,
  blackhole,
  delay,
  expect,
  expectCall,
  fail,
  onCall,
  reply,
  serviceTest,
  type Action,
  type MockService,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';

/** The outbox waits 5 minutes after a failed call, then 10 (packages/notify-kit/src/task.ts). */
const MINUTE = 60_000;
const TIME_SCALE = 0.02;
/** How long the app then waits for an answer: a shortened limit keeps its first second (tools/service-kit/testing/shim). */
const waited = (limitMs: number): number => 1000 + (limitMs - 1000) * TIME_SCALE;

export interface FakeTaskInbox {
  /** The call; it creates the task until a test says otherwise. */
  readonly create: MockService<typeof TaskInboxService>['createInboxTask'];
  /** What `create` does by default, for an action that fails afterwards. */
  readonly accept: Action<CreateInboxTaskRequest, { taskId: string; replayed: boolean }>;
  /** Every task it created, by request ID: a repeated call answers the first one's task. */
  readonly tasks: ReadonlyMap<string, CreateInboxTaskRequest>;
}

/** Tasks' TaskInbox, behind the dependency `tasks` of app.toml. */
export function fakeTaskInbox(mock: ServiceTestContext['mock'], dependency = 'tasks'): FakeTaskInbox {
  const { createInboxTask: create } = mock(dependency, TaskInboxService);
  const tasks = new Map<string, CreateInboxTaskRequest>();
  const accept: FakeTaskInbox['accept'] = act((request) => {
    const replayed = tasks.has(request.requestId);
    if (!replayed) tasks.set(request.requestId, request);
    return reply({ taskId: `task-${request.requestId}`, replayed });
  });
  onCall(create).willByDefault(accept);
  return { create, accept, tasks };
}

/** `count` calls of the outbox that ended so (its log line). */
const ended = (service: RunningService, outcome: 'done' | 'retry', count = 1): Promise<void> =>
  service.logged(new RegExp(`"event":"task".*"outcome":"${outcome}"`, 'u'), count);

/**
 * The tests every app with the plugin `notifications` passes. `remind` gives the running app one reason for a reminder,
 * which its alarm sends. `path` is an owner's read that answers 200. `others` fakes what else that alarm calls, before
 * the app starts.
 */
export function reminderFaults(
  path: string,
  remind: (service: RunningService) => Promise<void>,
  others: (test: ServiceTestContext) => void = () => undefined,
): void {
  serviceTest('makes one task of a reminder, though Tasks refuses it once and loses an answer', async (context) => {
    others(context);
    const inbox = fakeTaskInbox(context.mock);
    const { attempt_ms: attemptMs } = context.limits('tasks');
    expectCall(inbox.create)
      .willOnce(fail('unavailable'))
      .willOnce(delay(waited(attemptMs) * 2, inbox.accept))
      .willOnce(inbox.accept);
    const service = await context.start({ timeScale: TIME_SCALE });
    await remind(service);
    await ended(service, 'retry');
    await service.advanceClock(5 * MINUTE);
    await ended(service, 'retry', 2);
    await service.advanceClock(10 * MINUTE);
    await ended(service, 'done');
    expect(inbox.tasks.size).toBe(1);
  });

  serviceTest('works on while Tasks is silent', async (context) => {
    others(context);
    const inbox = fakeTaskInbox(context.mock);
    expectCall(inbox.create).willRepeatedly(blackhole());
    const service = await context.start({ timeScale: TIME_SCALE });
    await remind(service);
    await inbox.create.called();
    expect((await service.fetch(path)).status).toBe(200);
    await ended(service, 'retry');
  });
}
